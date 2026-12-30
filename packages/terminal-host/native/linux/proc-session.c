/* The proc fd identifies the incarnation ultimately signaled by the kernel. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

struct identity {
    pid_t pid, sid;
    uid_t uid;
    char state;
    unsigned long long birth_sec, birth_usec;
};

static bool number(const char *text, unsigned long long *value)
{
    char *end;
    if (*text < '0' || *text > '9') return false;
    errno = 0;
    *value = strtoull(text, &end, 10);
    return !errno && !*end;
}

static pid_t pid_number(const char *text)
{
    unsigned long long value;
    return number(text, &value) && value > 1 && value <= INT_MAX ? (pid_t)value : 0;
}

static int open_process(pid_t pid)
{
    char path[32];
    snprintf(path, sizeof(path), "/proc/%d", pid);
    /* pidfd_send_signal accepts proc PID directory file operations, which
       O_PATH would replace with the kernel's path-only operations. */
    return open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
}

static int read_proc(int process, const char *name, char *data, size_t capacity)
{
    int fd = openat(process, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return errno == ENOENT ? ESRCH : errno;
    size_t length = 0;
    while (length < capacity - 1) {
        ssize_t count = read(fd, data + length, capacity - 1 - length);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) {
            int error = errno;
            close(fd);
            return error;
        }
        if (!count) break;
        length += (size_t)count;
    }
    close(fd);
    data[length] = '\0';
    return length == capacity - 1 ? EOVERFLOW : 0;
}

static int read_identity(int process, pid_t pid, struct identity *value)
{
    char data[8192];
    int error = read_proc(process, "stat", data, sizeof(data));
    if (error) return error;
    /* comm is parenthesized and may itself contain whitespace and ")". */
    char *end_comm = strrchr(data, ')');
    if (!end_comm || end_comm[1] != ' ' || !end_comm[2] || end_comm[3] != ' ') return EPROTO;
    value->pid = pid;
    value->state = end_comm[2];
    unsigned long long sid = 0, start_ticks = 0;
    char *field = end_comm + 4;
    for (int i = 4; i <= 22; ++i) {
        char *next = strchr(field, ' ');
        if (!next || next == field) return EPROTO;
        *next = '\0';
        if (i == 6 && !number(field, &sid)) return EPROTO;
        if (i == 22 && !number(field, &start_ticks)) return EPROTO;
        field = next + 1;
    }
    if (sid > INT_MAX) return EPROTO;
    value->sid = (pid_t)sid;
    long ticks_per_second = sysconf(_SC_CLK_TCK);
    if (ticks_per_second <= 0 || ticks_per_second > 1000000) return ENOTSUP;
    value->birth_sec = start_ticks / (unsigned long long)ticks_per_second;
    value->birth_usec = (start_ticks % (unsigned long long)ticks_per_second) * 1000000 /
                        (unsigned long long)ticks_per_second;

    error = read_proc(process, "status", data, sizeof(data));
    if (error) return error;
    const char *uid_line = strstr(data, "\nUid:");
    unsigned int real_uid, effective_uid, saved_uid, fs_uid;
    if (!uid_line || sscanf(uid_line, "\nUid: %u %u %u %u", &real_uid, &effective_uid, &saved_uid, &fs_uid) != 4)
        return EPROTO;
    if (effective_uid != real_uid || saved_uid != real_uid || fs_uid != real_uid) return EPERM;
    value->uid = (uid_t)real_uid;
    return 0;
}

static int inspect(pid_t pid, struct identity *value)
{
    int fd = open_process(pid);
    if (fd < 0) return errno == ENOENT ? ESRCH : errno;
    int error = read_identity(fd, pid, value);
    close(fd);
    return error;
}

static void print_identity(const struct identity *value)
{
    printf("{\"pid\":%d,\"sid\":%d,\"uid\":%u,\"status\":%d,"
           "\"birthSec\":%llu,\"birthUsec\":%llu,\"tokenError\":0,\"audit\":[]}",
           value->pid, value->sid, value->uid, (value->state == 'Z' || value->state == 'X') ? 5 : 2,
           value->birth_sec, value->birth_usec);
}

static int print_members(pid_t sid)
{
    DIR *processes = opendir("/proc");
    if (!processes) return 66;
    bool complete = true, printed = false;
    fputs("{\"members\":[", stdout);
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(processes);
        if (!entry) {
            if (errno) complete = false;
            break;
        }
        pid_t pid = pid_number(entry->d_name);
        if (!pid) continue;
        pid_t observed = getsid(pid);
        if (observed < 0 && errno != ESRCH) complete = false;
        if (observed != sid) continue;
        struct identity value;
        int error = inspect(pid, &value);
        if (error) {
            if (error != ESRCH) complete = false;
            continue;
        }
        if (value.sid != sid) continue;
        if (printed) putchar(',');
        print_identity(&value);
        printed = true;
    }
    closedir(processes);
    printf("],\"complete\":%s}\n", complete ? "true" : "false");
    return 0;
}

static int signal_process(pid_t sid, pid_t pid, unsigned long long sec,
                          unsigned long long usec, int signal)
{
    int fd = open_process(pid);
    if (fd < 0) return errno == ENOENT ? ESRCH : errno;
    struct identity value;
    int error = read_identity(fd, pid, &value);
    if (!error && (value.sid != sid || value.uid != getuid() ||
                   value.birth_sec != sec || value.birth_usec != usec)) error = ESTALE;
    if (!error && syscall(SYS_pidfd_send_signal, fd, signal, NULL, 0) < 0) error = errno;
    close(fd);
    return error;
}

int main(int argc, char **argv)
{
    if (getuid() == 0 || getuid() != geteuid() || getgid() != getegid()) return 77;
    if (argc == 2 && !strcmp(argv[1], "peer")) {
        struct ucred peer;
        socklen_t length = sizeof(peer);
        if (getsockopt(3, SOL_SOCKET, SO_PEERCRED, &peer, &length) || length != sizeof(peer)) return 78;
        printf("{\"uid\":%u,\"pid\":%d}\n", peer.uid, peer.pid);
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "probe")) {
        int fd = open_process(getpid());
        bool available = fd >= 0 && syscall(SYS_pidfd_send_signal, fd, 0, NULL, 0) == 0;
        if (fd >= 0) close(fd);
        printf("{\"pidfd\":%s}\n", available ? "true" : "false");
        return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "inspect")) {
        pid_t pid = pid_number(argv[2]);
        if (!pid) return 64;
        struct identity value;
        int error = inspect(pid, &value);
        if (error) {
            printf("{\"error\":%d}\n", error);
            return 1;
        }
        print_identity(&value);
        putchar('\n');
        return 0;
    }
    if (argc == 3 && !strcmp(argv[1], "list")) {
        pid_t sid = pid_number(argv[2]);
        return sid && sid != getsid(0) ? print_members(sid) : 65;
    }
    if (argc == 7 && !strcmp(argv[1], "signal")) {
        pid_t sid = pid_number(argv[2]), pid = pid_number(argv[3]);
        unsigned long long sec, usec, signal;
        if (!sid || !pid || sid == getsid(0) || !number(argv[4], &sec) ||
            !number(argv[5], &usec) || usec >= 1000000 || !number(argv[6], &signal) ||
            (signal != SIGTERM && signal != SIGKILL)) return 64;
        printf("{\"error\":%d}\n", signal_process(sid, pid, sec, usec, (int)signal));
        return 0;
    }
    return 64;
}
