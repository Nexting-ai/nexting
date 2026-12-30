/* Read-only observation of the current user's local graphical logind session. */
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <inttypes.h>
#include <poll.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <systemd/sd-bus.h>
#include <systemd/sd-login.h>
#include <time.h>
#include <unistd.h>

static const char service[] = "org.freedesktop.login1";
static const char manager[] = "/org/freedesktop/login1";
static const char session_interface[] = "org.freedesktop.login1.Session";
static const char system_socket[] = "/run/dbus/system_bus_socket";
static const char system_address[] = "unix:path=/run/dbus/system_bus_socket";

enum lock_state { UNKNOWN, LOCKED, UNLOCKED };

struct binding {
    char id[65];
    uint64_t started_usec;
};

struct observation {
    struct binding session;
    bool available;
    enum lock_state lock;
};

struct system_bus {
    sd_bus *bus;
    char session_path[256];
    bool lock_changed;
};

static bool valid_id(const char *id)
{
    size_t length = strlen(id);
    if (length == 0 || length > 64) return false;
    for (size_t i = 0; i < length; ++i) {
        char c = id[i];
        if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'z') &&
            !(c >= 'A' && c <= 'Z') && c != '-') return false;
    }
    return true;
}

/* Returns 1 for a candidate, 0 for a verified ineligible session, or an error. */
static int eligible_session(const char *id)
{
    char *type = NULL, *class = NULL, *seat = NULL;
    int result = sd_session_get_type(id, &type);
    if (result < 0) goto done;
    if (strcmp(type, "wayland") && strcmp(type, "x11")) { result = 0; goto done; }
    result = sd_session_get_class(id, &class);
    if (result < 0) goto done;
    if (strcmp(class, "user")) { result = 0; goto done; }
    result = sd_session_is_remote(id);
    if (result < 0) goto done;
    if (result) { result = 0; goto done; }
    result = sd_session_get_seat(id, &seat);
    if (result < 0) goto done;
    result = *seat ? sd_session_is_active(id) : 0;
done:
    free(type);
    free(class);
    free(seat);
    return result;
}

enum properties {
    ACTIVE = 1 << 0, CAN_LOCK = 1 << 1, LOCKED_HINT = 1 << 2, USER = 1 << 3,
    STARTED = 1 << 4, ID = 1 << 5, REMOTE = 1 << 6, TYPE = 1 << 7, CLASS = 1 << 8,
    COMPLETE = (1 << 9) - 1,
};

struct details {
    const char *id, *type, *class;
    uint64_t start;
    uint32_t uid;
    int active, lockable, locked, remote;
};

static int read_details(sd_bus_message *reply, struct details *details)
{
    unsigned seen = 0;
    int r = sd_bus_message_enter_container(reply, 'a', "{sv}");
    if (r <= 0) return -EPROTO;
    while ((r = sd_bus_message_enter_container(reply, 'e', "sv")) > 0) {
        const char *name, *signature = NULL;
        if (sd_bus_message_read(reply, "s", &name) <= 0) return -EPROTO;
        enum properties property = 0;
        void *data = NULL;
        if (!strcmp(name, "Active")) { property = ACTIVE; data = &details->active; signature = "b"; }
        else if (!strcmp(name, "CanLock")) { property = CAN_LOCK; data = &details->lockable; signature = "b"; }
        else if (!strcmp(name, "LockedHint")) { property = LOCKED_HINT; data = &details->locked; signature = "b"; }
        else if (!strcmp(name, "Remote")) { property = REMOTE; data = &details->remote; signature = "b"; }
        else if (!strcmp(name, "TimestampMonotonic")) { property = STARTED; data = &details->start; signature = "t"; }
        else if (!strcmp(name, "Id")) { property = ID; data = &details->id; signature = "s"; }
        else if (!strcmp(name, "Type")) { property = TYPE; data = &details->type; signature = "s"; }
        else if (!strcmp(name, "Class")) { property = CLASS; data = &details->class; signature = "s"; }
        else if (!strcmp(name, "User")) { property = USER; signature = "(uo)"; }
        if (!property) {
            if (sd_bus_message_skip(reply, "v") < 0) return -EPROTO;
        } else {
            if ((seen & property) || sd_bus_message_enter_container(reply, 'v', signature) <= 0) return -EPROTO;
            switch (*signature) {
            case 'b': r = sd_bus_message_read(reply, "b", (int *)data); break;
            case 's': r = sd_bus_message_read(reply, "s", (const char **)data); break;
            case 't': r = sd_bus_message_read(reply, "t", (uint64_t *)data); break;
            case '(': {
                const char *user_path;
                r = sd_bus_message_read(reply, "(uo)", &details->uid, &user_path);
                break;
            }
            default: return -EPROTO;
            }
            if (r <= 0 || sd_bus_message_exit_container(reply) < 0) return -EPROTO;
            seen |= property;
        }
        if (sd_bus_message_exit_container(reply) < 0) return -EPROTO;
    }
    return r < 0 || seen != COMPLETE ? -EPROTO : 0;
}

/* Track lock notifications as well as snapshots so a lock/unlock pair between
   samples still invalidates the manager's previous lock epoch. */
static int on_properties_changed(sd_bus_message *message, void *data, sd_bus_error *error)
{
    (void)error;
    struct system_bus *state = data;
    const char *path = sd_bus_message_get_path(message), *interface;
    if (!path || strcmp(path, state->session_path) ||
        sd_bus_message_read(message, "s", &interface) <= 0 || strcmp(interface, session_interface))
        return 0;
    if (sd_bus_message_enter_container(message, 'a', "{sv}") <= 0) return 0;
    int status;
    while ((status = sd_bus_message_enter_container(message, 'e', "sv")) > 0) {
        const char *property;
        if (sd_bus_message_read(message, "s", &property) <= 0) return 0;
        if (!strcmp(property, "LockedHint") || !strcmp(property, "Active"))
            state->lock_changed = true;
        if (sd_bus_message_skip(message, "v") < 0 || sd_bus_message_exit_container(message) < 0)
            return 0;
    }
    if (status < 0 || sd_bus_message_exit_container(message) < 0 ||
        sd_bus_message_enter_container(message, 'a', "s") <= 0) return 0;
    const char *property;
    while (sd_bus_message_read(message, "s", &property) > 0) {
        if (!strcmp(property, "LockedHint") || !strcmp(property, "Active"))
            state->lock_changed = true;
    }
    return 0;
}

static int open_system_bus(struct system_bus *state)
{
    sd_bus **bus = &state->bus;
    struct stat stat;
    if (lstat(system_socket, &stat) || !S_ISSOCK(stat.st_mode) || stat.st_uid != 0) return -EACCES;
    int r = sd_bus_new(bus);
    if (r >= 0) r = sd_bus_set_address(*bus, system_address);
    if (r >= 0) r = sd_bus_set_bus_client(*bus, 1);
    if (r >= 0) r = sd_bus_set_method_call_timeout(*bus, 200000);
    if (r >= 0) r = sd_bus_start(*bus);
    if (r >= 0) r = sd_bus_match_signal(*bus, NULL, service, NULL,
                                      "org.freedesktop.DBus.Properties", "PropertiesChanged",
                                      on_properties_changed, state);
    if (r < 0) *bus = sd_bus_unref(*bus);
    return r;
}

static int observe_candidate(struct system_bus *state, const char *id, uid_t uid, struct observation *observed)
{
    if (!state->bus && open_system_bus(state) < 0) return -ENOTCONN;
    sd_bus_message *path_message = NULL, *properties = NULL;
    const char *path = NULL;
    int r = sd_bus_call_method(state->bus, service, manager, "org.freedesktop.login1.Manager",
                               "GetSession", NULL, &path_message, "s", id);
    if (r >= 0) {
        r = sd_bus_message_read(path_message, "o", &path);
        if (r <= 0 || strlen(path) >= sizeof(state->session_path)) r = -EPROTO;
        else strcpy(state->session_path, path);
    }
    if (r >= 0) {
        r = sd_bus_call_method(state->bus, service, path, "org.freedesktop.DBus.Properties",
                               "GetAll", NULL, &properties, "s", session_interface);
    }
    struct details value = {0};
    if (r >= 0) r = read_details(properties, &value);
    if (r >= 0) {
        if (value.uid != uid || strcmp(value.id, id) || strcmp(value.class, "user") ||
            (strcmp(value.type, "wayland") && strcmp(value.type, "x11")) ||
            value.remote || !value.active || !value.start) {
            r = -ESTALE;
        } else {
            strcpy(observed->session.id, id);
            observed->session.started_usec = value.start;
            observed->available = true;
            observed->lock = value.lockable ? (value.locked ? LOCKED : UNLOCKED) : UNKNOWN;
        }
    } else {
        state->bus = sd_bus_unref(state->bus);
    }
    sd_bus_message_unref(properties);
    sd_bus_message_unref(path_message);
    return r;
}

static struct observation observe(struct system_bus *bus, uid_t uid, const struct observation *prior)
{
    struct observation result = {.session = prior->session, .available = prior->available, .lock = UNKNOWN};
    char **sessions = NULL;
    int count = sd_uid_get_sessions(uid, 0, &sessions);
    if (count < 0) return result;
    const char *candidate = NULL;
    bool prior_found = false, complete = true;
    for (int i = 0; i < count; ++i) {
        const char *id = sessions[i];
        if (!strcmp(prior->session.id, id)) prior_found = true;
        if (!valid_id(id)) { complete = false; continue; }
        int status = eligible_session(id);
        if (status < 0) complete = false;
        if (status > 0) {
            if (candidate) complete = false;
            candidate = id;
        }
    }
    if (complete && candidate) (void)observe_candidate(bus, candidate, uid, &result);
    else if (complete && !prior_found) result.available = false;
    for (int i = 0; i < count; ++i) free(sessions[i]);
    free(sessions);
    return result;
}

static void dispatch_changes(struct system_bus *state)
{
    if (!state->bus) return;
    for (size_t i = 0; i < 128; ++i) {
        int result = sd_bus_process(state->bus, NULL);
        if (result == 0) return;
        if (result < 0) break;
    }
    state->bus = sd_bus_unref(state->bus);
    state->lock_changed = true;
}

static const char *lock_name(enum lock_state lock)
{
    if (lock == LOCKED) return "locked";
    return lock == UNLOCKED ? "unlocked" : "unknown";
}

int main(int argc, char **argv)
{
    bool once = argc == 2 && !strcmp(argv[1], "--once");
    if ((argc != 1 && !once) || !getuid() || getuid() != geteuid() || getgid() != getegid()) return 64;
    struct system_bus bus = {0};
    struct observation prior = {.lock = UNKNOWN};
    uint64_t revision = 0;
    int result = 0;
    do {
        struct timespec began;
        if (clock_gettime(CLOCK_MONOTONIC, &began)) { result = 65; break; }
        uint64_t observed_ns = (uint64_t)began.tv_sec * 1000000000 + (uint64_t)began.tv_nsec;
        dispatch_changes(&bus);
        bool changed_before_read = bus.lock_changed;
        bus.lock_changed = false;
        struct observation current = observe(&bus, getuid(), &prior);
        dispatch_changes(&bus);
        /* A notification received during the read may postdate the snapshot. */
        if (!bus.bus || bus.lock_changed) current.lock = UNKNOWN;
        bool transition = changed_before_read || bus.lock_changed || prior.available != current.available || prior.lock != current.lock ||
            strcmp(prior.session.id, current.session.id) ||
            prior.session.started_usec != current.session.started_usec;
        bus.lock_changed = false;
        int written = printf("{\"type\":\"osObservation\",\"osOwner\":\"uid:%u\","
                             "\"osSession\":\"%s-%" PRIu64 "\",\"available\":%s,"
                             "\"lock\":\"%s\",\"transition\":%s,\"revision\":\"%" PRIu64 "\","
                             "\"observedMonotonicNs\":\"%" PRIu64 "\"}\n",
                             getuid(), current.session.id[0] ? current.session.id : "unknown",
                             current.session.started_usec, current.available ? "true" : "false",
                             lock_name(current.lock), transition ? "true" : "false", ++revision, observed_ns);
        if (written < 0 || fflush(stdout)) { result = 66; break; }
        prior = current;
        if (once) break;
        struct pollfd parent = {.fd = STDIN_FILENO, .events = POLLIN};
        int ready = poll(&parent, 1, 300);
        if (ready != 0) break;
    } while (true);
    sd_bus_unref(bus.bus);
    return result;
}
