// Nexting process identity helper, promoted from audited task P0. See SOURCES.md.
// No command-line/process-content collection; never signal by bare PID/group.
#include <libproc.h>
#include <sys/proc_info.h>
#include <mach/mach.h>
#include <mach/mach_traps.h>
#include <bsm/libbsm.h>
#include <unistd.h>
#include <signal.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <sys/socket.h>

typedef struct {
  struct proc_bsdinfo b;
  pid_t sid;
  audit_token_t token;
  int token_error;
} Identity;

static int identity(pid_t pid, Identity *out) {
  memset(out, 0, sizeof(*out));
  errno=0;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &out->b, sizeof(out->b)) != sizeof(out->b)) return errno?errno:ESRCH;
  out->sid = getsid(pid);
  if (out->sid < 0) return errno;
  mach_port_t port = MACH_PORT_NULL;
  kern_return_t kr = task_name_for_pid(mach_task_self(), pid, &port);
  if (kr == KERN_SUCCESS) {
    mach_msg_type_number_t count = TASK_AUDIT_TOKEN_COUNT;
    kr = task_info(port, TASK_AUDIT_TOKEN, (task_info_t)&out->token, &count);
    mach_port_deallocate(mach_task_self(), port);
    if (kr == KERN_SUCCESS && count != TASK_AUDIT_TOKEN_COUNT) kr = KERN_INVALID_ARGUMENT;
  }
  out->token_error = kr;
  struct proc_bsdinfo after;
  errno=0;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &after, sizeof(after)) != sizeof(after)) return errno?errno:ESRCH;
  if (after.pbi_start_tvsec != out->b.pbi_start_tvsec || after.pbi_start_tvusec != out->b.pbi_start_tvusec ||
      after.pbi_uid != out->b.pbi_uid || getsid(pid) != out->sid) return ESTALE;
  if (kr == KERN_SUCCESS && (audit_token_to_pid(out->token) != pid || audit_token_to_euid(out->token) != out->b.pbi_uid)) return ESTALE;
  return 0;
}

static void print_identity(const Identity *i) {
  printf("{\"pid\":%u,\"ppid\":%u,\"pgid\":%u,\"sid\":%d,\"uid\":%u,\"status\":%u,\"birthSec\":%llu,\"birthUsec\":%llu,\"tokenError\":%d,\"audit\":[",
    i->b.pbi_pid, i->b.pbi_ppid, i->b.pbi_pgid, i->sid, i->b.pbi_uid, i->b.pbi_status,
    i->b.pbi_start_tvsec, i->b.pbi_start_tvusec, i->token_error);
  for (int j=0;j<8;j++) printf("%s%u",j?",":"", i->token.val[j]);
  printf("]}");
}

static unsigned long long number(const char *s) {
  char *end = NULL; errno = 0;
  unsigned long long n = strtoull(s, &end, 10);
  if (errno || !*s || *end || *s<'0' || *s>'9') { fprintf(stderr,"invalid_number\n"); exit(64); }
  return n;
}

static pid_t pid_number(const char *s){
  unsigned long long n=number(s);
  if(n<=1||n>INT_MAX){fprintf(stderr,"invalid_pid\n");exit(64);}
  return (pid_t)n;
}

int main(int argc, char **argv) {
  if(getuid()==0 || getuid()!=geteuid() || getgid()!=getegid())return 77;
  if(argc==2 && !strcmp(argv[1],"peer")){uid_t uid;gid_t gid;if(getpeereid(3,&uid,&gid))return 78;printf("{\"uid\":%u,\"gid\":%u}\n",uid,gid);return 0;}
  if (argc == 3 && !strcmp(argv[1], "inspect")) {
    Identity i; int e = identity(pid_number(argv[2]), &i);
    if (e) {printf("{\"error\":%d}\n",e);return 1;}
    print_identity(&i);puts("");return 0;
  }
  if (argc == 3 && !strcmp(argv[1], "list")) {
    pid_t sid = pid_number(argv[2]);
    if (sid <= 1 || sid == getsid(0)) return 65;
    int capacity = proc_listallpids(NULL,0) + 512;
    if (capacity <= 512 || capacity > 262144) return 66;
    pid_t *pids = calloc((size_t)capacity,sizeof(pid_t)); if(!pids)return 67;
    int count = proc_listallpids(pids,capacity*(int)sizeof(pid_t));
    if(count < 0 || count >= capacity){free(pids);return 68;}
    printf("{\"members\":[");int printed=0,complete=1;
    for(int k=0;k<count;k++) {
      pid_t pid = pids[k];
      if(pid<=1)continue;
      errno=0; pid_t observed_sid=getsid(pid);
      if(observed_sid<0){if(errno!=ESRCH)complete=0;continue;}
      if(observed_sid!=sid)continue;
      Identity i;int e=identity(pid,&i);
      if(e){if(printed++)printf(",");printf("{\"pid\":%d,\"error\":%d}",pid,e);continue;}
      if(i.sid!=sid)continue;
      if(printed++)printf(",");print_identity(&i);
    }
    printf("],\"complete\":%s}\n",complete?"true":"false");free(pids);return 0;
  }
  if (argc == 15 && !strcmp(argv[1], "signal")) {
    pid_t sid=pid_number(argv[2]), pid=pid_number(argv[3]);
    uint64_t sec=number(argv[4]), usec=number(argv[5]);unsigned long long rawSig=number(argv[6]);
    if(rawSig>=NSIG||usec>=1000000)return 64;
    int sig=(int)rawSig;
    if(sid<=1 || pid<=1 || sid==getsid(0) || (sig!=SIGTERM&&sig!=SIGKILL&&sig!=SIGSTOP&&sig!=SIGCONT)) return 65;
    audit_token_t token;
    for(int k=0;k<8;k++){unsigned long long n=number(argv[7+k]);if(n>UINT32_MAX)return 64;token.val[k]=(uint32_t)n;}
    Identity i;int e=identity(pid,&i);
    if(!e && (i.sid!=sid || i.b.pbi_uid!=getuid() || i.b.pbi_start_tvsec!=sec || i.b.pbi_start_tvusec!=usec ||
      audit_token_to_pid(token)!=pid || audit_token_to_euid(token)!=getuid())) e=ESTALE;
    if(!e && i.token_error) e=ENOTSUP;
    // The kernel verifies the saved audit token's PID version atomically.
    if(!e) e=proc_signal_with_audittoken(&token,sig);
    printf("{\"pid\":%d,\"signal\":%d,\"error\":%d}\n",pid,sig,e);return 0;
  }
  fprintf(stderr,"usage: inspect PID | list SID | signal SID PID SEC USEC SIG TOKEN[8]\n");return 64;
}
