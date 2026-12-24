/*
 * Local administrator-installed macOS power lease. No general command
 * execution, no caller-supplied paths, no remote privilege installation.
 * The only privileged mutation is pmset disablesleep 1 and restoration to 0
 * after observing 0 before this lease. See docs/host-management.md.
 */
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/file.h>
#include <sys/proc_info.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define STATE_DIR "/var/db/nexus-power"
static volatile sig_atomic_t stopping;
static void stop_signal(int sig) { (void)sig; stopping=1; }
static void report(const char *state) { printf("%s\n",state); fflush(stdout); }
static long long seconds_now(void) {
  struct timespec t;
  if(clock_gettime(CLOCK_MONOTONIC,&t)!=0)return 0;
  return (long long)t.tv_sec;
}
static bool private_file(int fd, bool directory) {
  struct stat s;
  return fd>=0 && fstat(fd,&s)==0 && s.st_uid==0 && (s.st_mode&0077)==0 &&
    (directory?S_ISDIR(s.st_mode):(S_ISREG(s.st_mode)&&s.st_nlink==1));
}
static bool info(pid_t pid, struct proc_bsdinfo *out) {
  return pid>1&&proc_pidinfo(pid,PROC_PIDTBSDINFO,0,out,sizeof(*out))==(int)sizeof(*out);
}
static bool same_process(pid_t pid,const struct proc_bsdinfo *original) {
  struct proc_bsdinfo now;
  return info(pid,&now)&&now.pbi_uid==original->pbi_uid&&
    now.pbi_start_tvsec==original->pbi_start_tvsec&&now.pbi_start_tvusec==original->pbi_start_tvusec;
}
static bool ancestor(pid_t pid) {
  pid_t parent=getppid();
  for(int i=0;i<8&&parent>1;i++){
    if(parent==pid)return true;
    struct proc_bsdinfo p;
    if(!info(parent,&p))return false;
    parent=p.pbi_ppid;
  }
  return false;
}
static bool read_number(const char *text,long *value) {
  if(!text||!*text)return false;
  char *end;
  errno=0;
  long n=strtol(text,&end,10);
  if(errno||n<=0||(*end!='\0'&&strcmp(end,"\n")!=0))return false;
  *value=n;
  return true;
}
static bool read_owner(int fd,uid_t *owner) {
  int file=openat(fd,"authorized_uid",O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
  char buf[64]={0};
  if(!private_file(file,false)){if(file>=0)close(file);return false;}
  ssize_t count=read(file,buf,sizeof(buf)-1);
  close(file);
  long uid;
  if(count<1||count>=(ssize_t)sizeof(buf)-1||!read_number(buf,&uid)||uid>2147483647L)return false;
  *owner=(uid_t)uid;
  return true;
}
/* Fixed argv and minimal environment. Each pmset child has /dev/null stdin;
 * the lease descriptor is not inherited by tools that could keep it alive. */
static bool pmset(char *const argv[],char *output,size_t size) {
  int pipes[2];
  if(pipe(pipes)!=0)return false;
  fcntl(pipes[0],F_SETFD,FD_CLOEXEC);fcntl(pipes[1],F_SETFD,FD_CLOEXEC);
  posix_spawn_file_actions_t actions;
  posix_spawnattr_t attr;
  posix_spawn_file_actions_init(&actions);
  posix_spawnattr_init(&attr);
  posix_spawnattr_setflags(&attr,POSIX_SPAWN_CLOEXEC_DEFAULT);
  posix_spawn_file_actions_addopen(&actions,STDIN_FILENO,"/dev/null",O_RDONLY,0);
  posix_spawn_file_actions_adddup2(&actions,pipes[1],STDOUT_FILENO);
  posix_spawn_file_actions_addopen(&actions,STDERR_FILENO,"/dev/null",O_WRONLY,0);
  posix_spawn_file_actions_addclose(&actions,pipes[0]);
  posix_spawn_file_actions_addclose(&actions,pipes[1]);
  char *const env[]={"PATH=/usr/bin:/bin:/usr/sbin:/sbin","LANG=C","LC_ALL=C",NULL};
  pid_t pid;
  int error=posix_spawn(&pid,"/usr/bin/pmset",&actions,&attr,argv,env);
  posix_spawn_file_actions_destroy(&actions);posix_spawnattr_destroy(&attr);
  close(pipes[1]);
  if(error){close(pipes[0]);return false;}
  long long deadline=seconds_now()+8;
  size_t used=0;
  bool done=false,valid=true;
  while(!done&&seconds_now()<deadline){
    struct pollfd p={pipes[0],POLLIN|POLLHUP,0};
    int ready=poll(&p,1,250);
    if(ready<0){if(errno==EINTR)continue;valid=false;break;}
    if(!ready)continue;
    char chunk[2048];
    ssize_t n=read(pipes[0],chunk,sizeof(chunk));
    if(n<=0){done=n==0;break;}
    if(output){if(used+(size_t)n>=size){valid=false;break;}memcpy(output+used,chunk,(size_t)n);used+=(size_t)n;}
  }
  close(pipes[0]);
  if(output)output[used]='\0';
  int status=0;pid_t reaped=0;
  while(seconds_now()<deadline){
    reaped=waitpid(pid,&status,WNOHANG);
    if(reaped==pid||reaped<0)break;
    usleep(20000);
  }
  if(reaped==0){kill(pid,SIGKILL);while(waitpid(pid,&status,0)<0&&errno==EINTR){};return false;}
  return valid&&done&&reaped==pid&&WIFEXITED(status)&&WEXITSTATUS(status)==0;
}
static int read_disabled(void) {
  char output[32768],*args[]={"pmset","-g",NULL};
  if(!pmset(args,output,sizeof(output)))return -1;
  char *save=NULL;
  for(char *line=strtok_r(output,"\n",&save);line;line=strtok_r(NULL,"\n",&save)){
    int value; char extra;
    if(sscanf(line," SleepDisabled %d %c",&value,&extra)==1&&(value==0||value==1))return value;
  }
  return -1;
}
static bool laptop(void) {
  char output[4096],*args[]={"pmset","-g","batt",NULL};
  return pmset(args,output,sizeof(output))&&strstr(output,"InternalBattery")!=NULL;
}
static bool set_disabled(bool value) {
  char *args[]={"pmset","disablesleep",value?"1":"0",NULL};
  return pmset(args,NULL,0)&&read_disabled()==(value?1:0);
}
int main(int argc,char **argv) {
  (void)argv;
  signal(SIGPIPE,SIG_IGN);
  signal(SIGTERM,stop_signal);signal(SIGINT,stop_signal);signal(SIGHUP,stop_signal);
  if(argc!=1||geteuid()!=0){report("denied");return 1;}
  int dir=open(STATE_DIR,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  uid_t allowed;long caller;
  if(!private_file(dir,true)||!read_owner(dir,&allowed)||
    !read_number(getenv("SUDO_UID"),&caller)||(uid_t)caller!=allowed){
    report("denied");return 1;
  }
  struct pollfd p={STDIN_FILENO,POLLIN,0};
  if(poll(&p,1,5000)<=0){report("denied");return 1;}
  // Read exactly one bounded PID line without stdio read-ahead.
  char line[32]={0};size_t len=0;
  while(len<sizeof(line)-1){
    if(poll(&p,1,1000)<=0||read(STDIN_FILENO,line+len,1)!=1){report("denied");return 1;}
    if(line[len++]=='\n')break;
  }
  long ownerPid;
  struct proc_bsdinfo original;
  char executable[PROC_PIDPATHINFO_MAXSIZE]={0};
  if(len==0||line[len-1]!='\n'||!read_number(line,&ownerPid)||ownerPid>2147483647L||
    !info((pid_t)ownerPid,&original)||original.pbi_uid!=allowed||!ancestor((pid_t)ownerPid)||
    proc_pidpath((pid_t)ownerPid,executable,sizeof(executable))<=0||
    !strrchr(executable,'/')||strcmp(strrchr(executable,'/'),"/node")!=0){
    report("denied");return 1;
  }
  int queue=kqueue();
  if(queue<0){report("unavailable");return 1;}
  fcntl(queue,F_SETFD,FD_CLOEXEC);
  struct kevent events[2];
  EV_SET(&events[0],(uintptr_t)ownerPid,EVFILT_PROC,EV_ADD|EV_ENABLE,NOTE_EXIT,0,NULL);
  EV_SET(&events[1],STDIN_FILENO,EVFILT_READ,EV_ADD|EV_ENABLE,0,0,NULL);
  if(kevent(queue,events,2,NULL,0,NULL)<0||!same_process((pid_t)ownerPid,&original)){
    report("denied");return 1;
  }
  int lock=openat(dir,"lock",O_RDWR|O_CREAT|O_NOFOLLOW|O_CLOEXEC,0600);
  if(!private_file(lock,false)||flock(lock,LOCK_EX|LOCK_NB)!=0){report("unavailable");return 1;}
  struct stat journal_stat;
  if(fstatat(dir,"lease",&journal_stat,AT_SYMLINK_NOFOLLOW)==0||errno!=ENOENT){report("recovery_required");return 1;}
  if(!laptop()||stopping){report("unavailable");return 1;}
  int prior=read_disabled();
  if(prior==1){report("external");return 0;}
  if(prior!=0||!same_process((pid_t)ownerPid,&original)||stopping){report("unavailable");return 1;}
  // Durable journal BEFORE system-wide mutation; a dead helper cannot be
  // mistaken for an externally managed hold. Recovery is deliberate/local.
  int journal=openat(dir,"lease",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
  if(journal<0){report("recovery_required");return 1;}
  if(dprintf(journal,"prior=0\npid=%ld\nstart=%llu.%llu\n",ownerPid,
    (unsigned long long)original.pbi_start_tvsec,(unsigned long long)original.pbi_start_tvusec)<0||
    fsync(journal)!=0||fsync(dir)!=0){close(journal);report("recovery_required");return 1;}
  close(journal);
  bool effective=set_disabled(true);
  if(effective)report("effective");
  long long deadline=seconds_now()+75,nextCheck=seconds_now()+10;
  bool externalChange=false;
  while(effective&&!stopping&&seconds_now()<deadline&&same_process((pid_t)ownerPid,&original)){
    struct timespec timeout={1,0};struct kevent event;
    int n=kevent(queue,NULL,0,&event,1,&timeout);
    if(n<0&&errno!=EINTR)break;
    if(n>0){
      if(event.filter==EVFILT_PROC)break;
      if(event.filter==EVFILT_READ){
        char pulse[64];ssize_t count=read(STDIN_FILENO,pulse,sizeof(pulse));
        if(count<=0)break;
        bool valid=true;for(ssize_t i=0;i<count;i++)if(pulse[i]!='K')valid=false;
        if(!valid)break;
        deadline=seconds_now()+75;
      }
    }
    if(seconds_now()>=nextCheck){
      if(read_disabled()!=1){externalChange=true;break;}
      nextCheck=seconds_now()+10;
    }
  }
  // Never override an observed external change. Keep the journal if the
  // exact state or restoration is uncertain; a local admin repairs it.
  int current=read_disabled();
  bool restored=!externalChange&&(current==0|| (current==1&&set_disabled(false)));
  if(restored&&unlinkat(dir,"lease",0)==0&&fsync(dir)==0){report("released");return 0;}
  report("recovery_required");return 1;
}
