/* Nexting owned startup barrier. No user code runs before identity enrollment. */
#define _GNU_SOURCE
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/types.h>
#include <unistd.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <sys/wait.h>
#include <signal.h>
#include <errno.h>
#ifdef __linux__
#include <sys/prctl.h>

static void reap_children(int signal) {
  (void)signal;
  int saved_errno=errno;
  while(waitpid(-1,NULL,WNOHANG)>0) {}
  errno=saved_errno;
}

static int allowed_shell(const char *shell) {
  if(!strncmp(shell,"/usr/bin/",9))shell+=9;
  else if(!strncmp(shell,"/bin/",5))shell+=5;
  else return 0;
  return !strcmp(shell,"bash") || !strcmp(shell,"zsh") || !strcmp(shell,"sh") ||
         !strcmp(shell,"dash") || !strcmp(shell,"fish");
}
#endif
static int write_all(int fd,const char *data,size_t length) {
  size_t written=0;
  while(written<length) {
    ssize_t count=write(fd,data+written,length-written);
    if(count<0&&errno==EINTR)continue;
    if(count<=0)return -1;
    written+=(size_t)count;
  }
  return 0;
}

int main(int argc, char **argv) {
  if(argc!=5 || getuid()==0 || getuid()!=geteuid() || getgid()!=getegid()) return 64;
#ifdef __linux__
  if(!allowed_shell(argv[2]) || prctl(PR_SET_CHILD_SUBREAPER,1,0,0,0))return 65;
#else
  if(strcmp(argv[2],"/bin/zsh") && strcmp(argv[2],"/bin/bash")) return 65;
#endif
  int fd=socket(AF_UNIX,SOCK_STREAM,0); if(fd<0)return 66;
  fcntl(fd,F_SETFD,FD_CLOEXEC);
  struct sockaddr_un addr={0}; addr.sun_family=AF_UNIX;
  if(strlen(argv[1])>=sizeof(addr.sun_path))return 67;
  strcpy(addr.sun_path,argv[1]);
  if(connect(fd,(struct sockaddr*)&addr,sizeof(addr)))return 68;
#ifdef __linux__
  struct ucred peer; socklen_t peer_size=sizeof(peer);
  if(getsockopt(fd,SOL_SOCKET,SO_PEERCRED,&peer,&peer_size) || peer_size!=sizeof(peer) || peer.uid!=getuid())return 69;
#else
  uid_t uid; gid_t gid;
  if(getpeereid(fd,&uid,&gid) || uid!=getuid())return 69;
#endif
  char pid[32]; int n=snprintf(pid,sizeof(pid),"%d\n",getpid());
  if(n<0 || (size_t)n>=sizeof(pid) || write_all(fd,pid,(size_t)n))return 70;
  struct pollfd p={.fd=fd,.events=POLLIN};
  if(poll(&p,1,10000)!=1)return 71;
  char approval=0; if(read(fd,&approval,1)!=1 || approval!='A')return 72;
  pid_t child=fork(); if(child<0)return 75;
  if(child>0) {
    /* Keep the originally enrolled SID leader alive through shell exec/rapid exit. */
    int status=0; pid_t waited;
    do { waited=waitpid(child,&status,0); } while(waited<0 && errno==EINTR);
    if(waited!=child)return 76;
#ifdef __linux__
    /* Subreaping keeps disowned descendants observable without waiting on PID 1. */
    struct sigaction action={.sa_handler=reap_children,.sa_flags=SA_RESTART|SA_NOCLDSTOP};
    sigemptyset(&action.sa_mask);
    if(sigaction(SIGCHLD,&action,NULL))return 76;
    reap_children(SIGCHLD);
#endif
    char result[64]; int length=snprintf(result,sizeof(result),"X %d %d\n",WIFEXITED(status)?WEXITSTATUS(status):-1,WIFSIGNALED(status)?WTERMSIG(status):0);
    if(length<0 || (size_t)length>=sizeof(result) || write_all(fd,result,(size_t)length))return 77;
    /* The manager first stops/reaps all other owned SID members. Keep this
       identity anchor alive while an unpredictable private drain marker is
       written through the SAME PTY stream as the shell's final output. */
    char command[66]; size_t used=0;
    for(;;) {
      char c; ssize_t got=read(fd,&c,1);
      if(got<0 && errno==EINTR)continue;
      if(got!=1)return 77;
      if(used>=sizeof(command))return 78;
      command[used++]=c;
      if(c!='\n')continue;
      if(used!=66 || command[0]!='D')return 79;
      for(size_t i=1;i<65;i++)if(!((command[i]>='0'&&command[i]<='9')||(command[i]>='a'&&command[i]<='f')))return 80;
      const char prefix[]="__NEXTING_DRAIN_";const size_t prefix_size=sizeof(prefix)-1;
      char marker[sizeof(prefix)-1+64+2];memcpy(marker,prefix,prefix_size);memcpy(marker+prefix_size,command+1,64);memcpy(marker+prefix_size+64,"__",2);
      if(write_all(STDOUT_FILENO,marker,sizeof(marker)))return 81;
      used=0;
    }
  }
  close(fd);
  if(chdir(argv[3]))return 73;
  if(!strcmp(argv[4],"isolated-test")) {
    if(!strcmp(argv[2],"/bin/zsh"))execl(argv[2],"zsh","-f","-i",(char*)0);
    else execl(argv[2],"bash","--noprofile","--norc","-i",(char*)0);
  } else if(!strcmp(argv[4],"login")) execl(argv[2],argv[2],"-l","-i",(char*)0);
  return 74;
}
