/* One password check for the unprivileged parent, over an inherited socketpair. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pwd.h>
#include <security/pam_appl.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

enum result { VERIFIED, INVALID, UNSUPPORTED };

/* pam_unix truncates longer tokens before passing them to unix_chkpwd. */
enum { MAX_PASSWORD = 512, CHECK_TIMEOUT_SECONDS = 8 };

struct conversation {
    char password[MAX_PASSWORD + 1];
    bool supplied;
    bool unsupported;
};

static bool owned_socket(pid_t parent)
{
    struct ucred peer;
    socklen_t length = sizeof(peer);
    int type;
    socklen_t type_length = sizeof(type);
    struct sockaddr_un local, remote;
    socklen_t local_length = sizeof(local), remote_length = sizeof(remote);
    return getsockopt(STDIN_FILENO, SOL_SOCKET, SO_PEERCRED, &peer, &length) == 0 &&
           length == sizeof(peer) && peer.pid == parent &&
           peer.uid == getuid() && peer.gid == getgid() &&
           getsockopt(STDIN_FILENO, SOL_SOCKET, SO_TYPE, &type, &type_length) == 0 &&
           type_length == sizeof(type) && type == SOCK_STREAM &&
           getsockname(STDIN_FILENO, (struct sockaddr *)&local, &local_length) == 0 &&
           getpeername(STDIN_FILENO, (struct sockaddr *)&remote, &remote_length) == 0 &&
           local_length == offsetof(struct sockaddr_un, sun_path) &&
           remote_length == offsetof(struct sockaddr_un, sun_path) &&
           local.sun_family == AF_UNIX && remote.sun_family == AF_UNIX;
}

static bool silence_stdio(void)
{
    int null = open("/dev/null", O_RDWR | O_NOFOLLOW | O_CLOEXEC);
    if (null < 0) return false;
    /* Keep stdin on the socket until the complete request has been read. */
    bool success = dup2(null, STDOUT_FILENO) == STDOUT_FILENO &&
                   dup2(null, STDERR_FILENO) == STDERR_FILENO;
    if (null != STDOUT_FILENO && null != STDERR_FILENO) close(null);
    return success;
}

static enum result read_password(struct conversation *state)
{
    size_t used = 0;
    while (used < sizeof(state->password)) {
        ssize_t count = read(STDIN_FILENO, state->password + used, sizeof(state->password) - used);
        if (count < 0 && errno == EINTR) continue;
        if (count < 0) return UNSUPPORTED;
        if (count == 0) break;
        used += (size_t)count;
    }
    if (used == 0 || used > MAX_PASSWORD || memchr(state->password, '\0', used)) return INVALID;
    state->password[used] = '\0';
    return VERIFIED;
}

static int prompt(int count, const struct pam_message **messages, struct pam_response **response, void *opaque)
{
    struct conversation *state = opaque;
    int secret = -1;
    if (count <= 0 || count > PAM_MAX_NUM_MSG) return PAM_CONV_ERR;
    for (int i = 0; i < count; ++i) {
        int style = messages[i]->msg_style;
        if (style == PAM_TEXT_INFO || style == PAM_ERROR_MSG) continue;
        if (style != PAM_PROMPT_ECHO_OFF || state->supplied || secret >= 0) {
            state->unsupported = true;
            return PAM_CONV_ERR;
        }
        secret = i;
    }
    struct pam_response *replies = calloc((size_t)count, sizeof(*replies));
    if (!replies) return PAM_BUF_ERR;
    if (secret >= 0) {
        replies[secret].resp = strdup(state->password);
        if (!replies[secret].resp) {
            free(replies);
            return PAM_BUF_ERR;
        }
        state->supplied = true;
        explicit_bzero(state->password, sizeof(state->password));
    }
    /* PAM owns the returned responses after a successful callback. */
    *response = replies;
    return PAM_SUCCESS;
}

static enum result verify(uid_t uid, struct conversation *state)
{
    struct passwd entry, *account = NULL;
    char buffer[16384];
    if (getpwuid_r(uid, &entry, buffer, sizeof(buffer), &account) ||
        !account || account->pw_uid != uid || !*account->pw_name) return UNSUPPORTED;
    const struct pam_conv conversation = {prompt, state};
    pam_handle_t *handle = NULL;
    int code = pam_start("login", account->pw_name, &conversation, &handle);
    if (code != PAM_SUCCESS) return UNSUPPORTED;

    const int flags = PAM_SILENT | PAM_DISALLOW_NULL_AUTHTOK;
    code = pam_authenticate(handle, flags);
    if (code == PAM_SUCCESS && state->supplied && !state->unsupported) code = pam_acct_mgmt(handle, flags);
    const void *authenticated = NULL;
    const bool verified = code == PAM_SUCCESS && state->supplied && !state->unsupported &&
        pam_get_item(handle, PAM_USER, &authenticated) == PAM_SUCCESS &&
        authenticated && strcmp(authenticated, account->pw_name) == 0;
    if (pam_end(handle, code) != PAM_SUCCESS || state->unsupported) return UNSUPPORTED;
    if (verified) return VERIFIED;
    if (code == PAM_AUTH_ERR || code == PAM_MAXTRIES || code == PAM_PERM_DENIED) return INVALID;
    return UNSUPPORTED;
}

int main(int argc, char **argv)
{
    if (argc != 3 || strcmp(argv[1], "--parent-pid") || !*argv[2] ||
        strspn(argv[2], "0123456789") != strlen(argv[2])) return UNSUPPORTED;
    errno = 0;
    long expected = strtol(argv[2], NULL, 10);
    uid_t uid = getuid();
    if (errno || expected <= 1 || expected > INT_MAX || !uid || uid != geteuid() || getgid() != getegid())
        return UNSUPPORTED;
    pid_t parent = (pid_t)expected;
    if (getppid() != parent || prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) ||
        getppid() != parent || prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) ||
        !owned_socket(parent) || close_range(3, UINT_MAX, 0) || !silence_stdio() || clearenv())
        return UNSUPPORTED;

    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGALRM);
    if (signal(SIGALRM, SIG_DFL) == SIG_ERR || sigprocmask(SIG_UNBLOCK, &mask, NULL)) return UNSUPPORTED;
    alarm(CHECK_TIMEOUT_SECONDS);

    struct conversation state = {0};
    enum result result = read_password(&state);
    if (close(STDIN_FILENO) != 0) result = UNSUPPORTED;
    if (result == VERIFIED) {
        /* PAM modules get a closed-input device after the secret socket is gone. */
        if (open("/dev/null", O_RDONLY | O_NOFOLLOW) != STDIN_FILENO || getppid() != parent)
            result = UNSUPPORTED;
        else result = verify(uid, &state);
    }
    explicit_bzero(&state, sizeof(state));
    return getppid() == parent ? result : UNSUPPORTED;
}
