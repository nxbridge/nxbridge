import {embeddedSource} from "../../shared/embedded-source.js";


export const windowsJobHolderSource=                             embeddedSource("csharp", `
public static class NxJobHolder {
 [StructLayout(LayoutKind.Sequential)] struct Association {public IntPtr key,port;}
 [StructLayout(LayoutKind.Sequential)] struct Security {public int size;public IntPtr descriptor;[MarshalAs(UnmanagedType.Bool)]public bool inherit;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {public int cb;public string reserved,desktop,title;public int x,y,width,height,xchars,ychars,fill,flags;public short show,reservedSize;public IntPtr reservedBytes,input,output,error;}
 [StructLayout(LayoutKind.Sequential)] struct Info {public IntPtr process,thread;public uint pid,tid;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObjectW(uint access,bool inherit,string name);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObjectW(ref Security security,string name);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool MoveFileExW(string source,string destination,uint flags);
 [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string value,uint revision,out IntPtr descriptor,out uint size);
 [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,ref Association value,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr data,uint size,out uint returned);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr CreateIoCompletionPort(IntPtr file,IntPtr port,IntPtr key,uint concurrency);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetQueuedCompletionStatus(IntPtr port,out uint message,out IntPtr key,out IntPtr value,uint timeout);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool inside);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForMultipleObjects(uint count,IntPtr[] handles,bool all,uint timeout);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out Info info);
 static Exception Error(){return new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
 static string Pipe(string job){return job.Substring(job.LastIndexOf('\\\\')+1)+"-native";}
 internal static IntPtr CreateJob(string name){
                                         
  string sid=System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
  Security security=new Security();security.size=Marshal.SizeOf(typeof(Security));uint size;
  if(!ConvertStringSecurityDescriptorToSecurityDescriptorW("O:"+sid+"D:P(A;;GA;;;"+sid+")(A;;GA;;;SY)",1,out security.descriptor,out size))throw Error();
  try{
   SetLastError(0);IntPtr job=CreateJobObjectW(ref security,name);int error=Marshal.GetLastWin32Error();
   if(job==IntPtr.Zero)throw new System.ComponentModel.Win32Exception(error);
   if(error==183){CloseHandle(job);throw new InvalidOperationException("job name already exists");}
   return job;
  }finally{LocalFree(security.descriptor);}
 }
 internal static IntPtr Identity(uint pid,long generation) {
  IntPtr handle=OpenProcess(0x101000,false,pid);if(handle==IntPtr.Zero){if(Marshal.GetLastWin32Error()==87)return IntPtr.Zero;throw Error();}
  long created,exited,kernel,user;
  if(!GetProcessTimes(handle,out created,out exited,out kernel,out user)){CloseHandle(handle);throw Error();}
  if(created!=generation){CloseHandle(handle);throw new InvalidOperationException("holder process generation changed");}return handle;
 }
                                                         
 public static string LaunchAttached(string name,uint pid,long generation,string completion) {
  string app=System.Reflection.Assembly.GetExecutingAssembly().Location;long own,exited,kernel,user;
  if(!GetProcessTimes(GetCurrentProcess(),out own,out exited,out kernel,out user))throw Error();
  using(var ready=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.ManualReset,name+"-ready"))
  using(var commit=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.ManualReset,name+"-commit")) {
   Startup startup=new Startup();startup.cb=Marshal.SizeOf(typeof(Startup));Info child;
   string command=NxOwnedCommand.Argument(app)+" job-hold "+NxOwnedCommand.Argument(name)+" "+pid+" "+generation+" "+GetCurrentProcessId()+" "+own+" direct "+NxOwnedCommand.Argument(completion);
   if(!CreateProcessW(app,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,false,0x08000000,IntPtr.Zero,null,ref startup,out child))throw Error();
   try{
    if(WaitForMultipleObjects(2,new IntPtr[]{ready.SafeWaitHandle.DangerousGetHandle(),child.process},false,10000)!=0)throw new InvalidOperationException("job holder startup unconfirmed");
    long created;if(!GetProcessTimes(child.process,out created,out exited,out kernel,out user))throw Error();
    commit.Set();return "{\\"name\\":"+NxHookIdentity.Json(name)+",\\"holder\\":{\\"pid\\":"+child.pid+",\\"startedAt\\":\\""+created+"\\"},\\"completionFile\\":"+NxHookIdentity.Json(completion)+"}";
   }finally{CloseHandle(child.thread);CloseHandle(child.process);}
  }
 }
 internal static void Complete(string file,string name,uint holderPid,long generation){
  string staging=file+"."+Guid.NewGuid().ToString("N")+".part";
  FileStream stream;
                                
  try{stream=new FileStream(staging,FileMode.CreateNew,FileAccess.Write,FileShare.None);}
  catch(DirectoryNotFoundException){return;}
  try{
   using(stream){
    byte[] bytes=new UTF8Encoding(false).GetBytes("{\\"version\\":2,\\"job\\":"+NxHookIdentity.Json(name)+",\\"holderPid\\":"+holderPid+",\\"holderStartedAt\\":\\""+generation+"\\",\\"activeProcesses\\":0}\\n");
    stream.Write(bytes,0,bytes.Length);stream.Flush(true);
   }
                                      
   if(!MoveFileExW(staging,file,1|8))throw Error();
  }finally{try{File.Delete(staging);}catch(DirectoryNotFoundException){}}
 }
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool CancelIoEx(Microsoft.Win32.SafeHandles.SafePipeHandle handle,IntPtr overlapped);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle handle,out uint pid);
 static void Await(System.IO.Pipes.PipeStream pipe,IAsyncResult work,Action<IAsyncResult> finish,System.Threading.WaitHandle closing,System.Diagnostics.Stopwatch timer,int timeout){
  using(var wait=work.AsyncWaitHandle){
   int remaining=Math.Max(0,timeout-(int)timer.ElapsedMilliseconds);
   bool complete=closing==null?wait.WaitOne(remaining):System.Threading.WaitHandle.WaitAny(new System.Threading.WaitHandle[]{wait,closing},remaining)==0;
   if(!complete)CancelIoEx(pipe.SafePipeHandle,IntPtr.Zero);
   try{finish(work);}catch(IOException){if(complete)throw;}
   if(!complete)throw new TimeoutException("native declaration canceled or timed out");
  }
 }
 static string ReadLine(System.IO.Pipes.PipeStream pipe,System.Threading.WaitHandle closing,System.Diagnostics.Stopwatch timer){
  var line=new MemoryStream();var bytes=new byte[256];int count=0;
  while(line.Length<2048){
   Await(pipe,pipe.BeginRead(bytes,0,bytes.Length,null,null),work=>count=pipe.EndRead(work),closing,timer,10000);
   if(count==0)throw new EndOfStreamException();
   int end=Array.IndexOf(bytes,(byte)10,0,count);
   line.Write(bytes,0,end<0?count:end);
   if(end>=0)return Encoding.UTF8.GetString(line.ToArray()).TrimEnd('\\r');
  }
  throw new InvalidDataException("native declaration too long");
 }
 static void WriteLine(System.IO.Pipes.PipeStream pipe,string line,System.Threading.WaitHandle closing,System.Diagnostics.Stopwatch timer){
  byte[] bytes=Encoding.UTF8.GetBytes(line.Replace('\\r',' ').Replace('\\n',' ')+"\\n");
  Await(pipe,pipe.BeginWrite(bytes,0,bytes.Length,null,null),pipe.EndWrite,closing,timer,10000);
 }
 static System.IO.Pipes.NamedPipeServerStream Server(string name){
  var sid=System.Security.Principal.WindowsIdentity.GetCurrent().User;
  var security=new System.IO.Pipes.PipeSecurity();
  security.SetAccessRuleProtection(true,false);
  security.AddAccessRule(new System.IO.Pipes.PipeAccessRule(sid,System.IO.Pipes.PipeAccessRights.FullControl,System.Security.AccessControl.AccessControlType.Allow));
  return new System.IO.Pipes.NamedPipeServerStream(Pipe(name),System.IO.Pipes.PipeDirection.InOut,1,System.IO.Pipes.PipeTransmissionMode.Byte,System.IO.Pipes.PipeOptions.Asynchronous,0,0,security);
 }
 internal static bool Empty(IntPtr job) {
  IntPtr accounting=Marshal.AllocHGlobal(48);
  try{uint returned;if(!QueryInformationJobObject(job,1,accounting,48,out returned))throw Error();return Marshal.ReadInt32(accounting,40)==0;}finally{Marshal.FreeHGlobal(accounting);}
 }
 public static int Declare(string[] args) {
  using(var pipe=new System.IO.Pipes.NamedPipeClientStream(".",Pipe(args[1]),System.IO.Pipes.PipeDirection.InOut,System.IO.Pipes.PipeOptions.Asynchronous,System.Security.Principal.TokenImpersonationLevel.Anonymous)){
   var timer=System.Diagnostics.Stopwatch.StartNew();pipe.Connect(10000);
   if(args.Length==6){
    uint server;
    if(!GetNamedPipeServerProcessId(pipe.SafePipeHandle,out server))throw Error();
    if(server!=UInt32.Parse(args[4]))throw new InvalidOperationException("native declaration holder changed");
    IntPtr holder=Identity(server,Int64.Parse(args[5]));
    if(holder==IntPtr.Zero)throw new InvalidOperationException("native declaration holder exited");
    CloseHandle(holder);
   }
   WriteLine(pipe,args[2]+" "+args[3],null,timer);
   string result=ReadLine(pipe,null,timer);
                                        
   try{WriteLine(pipe,"ack",null,timer);}catch(IOException){}catch(TimeoutException){}
   if(result!="ok")throw new InvalidOperationException(result);
   Console.Write("\\"ok\\"");return 0;
  }
 }
 public static int Run(string[] args) {
  string name=args[1];uint pid=UInt32.Parse(args[2]),parentPid=UInt32.Parse(args[4]);long generation=Int64.Parse(args[3]),parentGeneration=Int64.Parse(args[5]);bool handoff=args[6]=="handoff";
  IntPtr job=IntPtr.Zero,port=IntPtr.Zero,parent=IntPtr.Zero,root=IntPtr.Zero,native=IntPtr.Zero;
  System.IO.Pipes.NamedPipeServerStream server=null;System.Threading.Thread receiver=null,watcher=null;
  var closing=new System.Threading.ManualResetEvent(false);
  try{
   job=OpenJobObjectW(14,false,name);if(job==IntPtr.Zero)throw Error();
   root=Identity(pid,generation);if(root==IntPtr.Zero)throw new InvalidOperationException("job root exited before holder");
   parent=Identity(parentPid,parentGeneration);if(parent==IntPtr.Zero)throw new InvalidOperationException("job launcher exited before holder");
   port=CreateIoCompletionPort(new IntPtr(-1),IntPtr.Zero,IntPtr.Zero,1);if(port==IntPtr.Zero)throw Error();
   Association association=new Association();association.port=port;
   if(!SetInformationJobObject(job,7,ref association,(uint)Marshal.SizeOf(typeof(Association))))throw Error();
   using(var ready=System.Threading.EventWaitHandle.OpenExisting(name+"-ready"))
   using(var commit=System.Threading.EventWaitHandle.OpenExisting(name+"-commit")){
    if(handoff)server=Server(name);
    ready.Set();uint state=WaitForMultipleObjects(2,new IntPtr[]{commit.SafeWaitHandle.DangerousGetHandle(),parent},false,0xffffffff);
    if(state>1)throw Error();
    if(state==1){if(!TerminateJobObject(job,1))throw Error();}
    else if(!handoff){IntPtr held=root;watcher=new System.Threading.Thread(()=>{if(WaitForMultipleObjects(2,new IntPtr[]{closing.SafeWaitHandle.DangerousGetHandle(),held},false,0xffffffff)==1)TerminateJobObject(job,1);}){IsBackground=true};watcher.Start();}
    else {
     var channel=server;uint nativePid=0;long nativeGeneration=0;
                                                
     receiver=new System.Threading.Thread(()=>{
      while(!closing.WaitOne(0)){
       IntPtr candidate=IntPtr.Zero;
       try{
                                            
        Await(channel,channel.BeginWaitForConnection(null,null),channel.EndWaitForConnection,closing,System.Diagnostics.Stopwatch.StartNew(),Int32.MaxValue);
        var timer=System.Diagnostics.Stopwatch.StartNew();string line=ReadLine(channel,closing,timer),reply;
        try{
         string[] values=line.Split(' ');uint requestedPid;long requestedGeneration;
         if(values.Length!=2||!UInt32.TryParse(values[0],out requestedPid)||requestedPid==0||!Int64.TryParse(values[1],out requestedGeneration)||requestedGeneration<=0)throw new InvalidOperationException("invalid native declaration");
         if(native!=IntPtr.Zero){if(requestedPid!=nativePid||requestedGeneration!=nativeGeneration)throw new InvalidOperationException("native root already declared");}
         else{
          candidate=Identity(requestedPid,requestedGeneration);
          if(candidate==IntPtr.Zero)throw new InvalidOperationException("native root exited before declaration");
          bool inside;if(!IsProcessInJob(candidate,job,out inside))throw Error();
          if(!inside||WaitForSingleObject(candidate,0)!=258)throw new InvalidOperationException("native root is not a live member of this Job");
          native=candidate;candidate=IntPtr.Zero;nativePid=requestedPid;nativeGeneration=requestedGeneration;
          IntPtr held=native;
          watcher=new System.Threading.Thread(()=>{if(WaitForMultipleObjects(2,new IntPtr[]{closing.SafeWaitHandle.DangerousGetHandle(),held},false,0xffffffff)==1)TerminateJobObject(job,1);}){IsBackground=true};watcher.Start();
         }
         reply="ok";
        }catch(Exception error){reply=error.Message;}
        WriteLine(channel,reply,closing,timer);
                                              
        ReadLine(channel,closing,timer);
       }catch(Exception){if(closing.WaitOne(0))break;}
       finally{if(candidate!=IntPtr.Zero)CloseHandle(candidate);try{if(channel.IsConnected)channel.Disconnect();}catch{}}
      }
     }){IsBackground=true};receiver.Start();
    }
   }
                                                   
   for(;;){
    if(Empty(job)){
     long own,exited,kernel,user;if(!GetProcessTimes(GetCurrentProcess(),out own,out exited,out kernel,out user))throw Error();
     Complete(args[7],name,GetCurrentProcessId(),own);return 0;
    }
    uint message;IntPtr key,value;
    if(!GetQueuedCompletionStatus(port,out message,out key,out value,3000)&&Marshal.GetLastWin32Error()!=258)throw Error();
   }
  }finally{
   closing.Set();if(receiver!=null)receiver.Join();if(server!=null)server.Dispose();if(watcher!=null)watcher.Join();
   foreach(IntPtr handle in new IntPtr[]{native,root,parent,job,port})if(handle!=IntPtr.Zero)CloseHandle(handle);closing.Dispose();
  }
 }
}
`);


export const windowsHookIdentitySource=                             embeddedSource("csharp", `
using System;using System.IO;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;
[assembly:DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
public static class NxHookIdentity {
 [StructLayout(LayoutKind.Sequential)] struct Basic {public IntPtr reserved1,peb,reserved2a,reserved2b;public UIntPtr pid,parent;}
 [StructLayout(LayoutKind.Sequential)] struct Unicode {public ushort length,maximum;public IntPtr buffer;}
 sealed class HeldProcess {public uint pid,parent;public long created;public IntPtr handle;public string image,launchImage;}
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool QueryFullProcessImageNameW(IntPtr process,uint flags,StringBuilder image,ref int size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr process,uint milliseconds);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr process);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(IntPtr source,IntPtr handle,IntPtr target,out IntPtr duplicate,uint access,bool inherit,uint options);
 [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process,int kind,out Basic info,int size,out int returned);
 [DllImport("ntdll.dll",EntryPoint="NtQueryInformationProcess")] static extern int QueryCommand(IntPtr process,int kind,IntPtr info,int size,out int returned);
 static string Command(IntPtr process) {
  int needed;QueryCommand(process,60,IntPtr.Zero,0,out needed);
  if(needed<Marshal.SizeOf(typeof(Unicode))||needed>1048576)throw new InvalidOperationException("native command line size unavailable");
  IntPtr buffer=Marshal.AllocHGlobal(needed);
  try {
   int returned;if(QueryCommand(process,60,buffer,needed,out returned)!=0)throw new InvalidOperationException("native command line unavailable");
   Unicode value=(Unicode)Marshal.PtrToStructure(buffer,typeof(Unicode));if(value.length==0)return "";
   long offset=value.buffer.ToInt64()-buffer.ToInt64();
   if(value.length%2!=0||offset<0||offset+value.length>needed)throw new InvalidOperationException("native command line range invalid");
   return Marshal.PtrToStringUni(value.buffer,value.length/2);
  } finally {Marshal.FreeHGlobal(buffer);}
 }
 internal static string Json(string text) {
  StringBuilder result=new StringBuilder("\\"");foreach(char ch in text){if(ch=='"'||ch=='\\\\')result.Append('\\\\').Append(ch);else if(ch<32||Char.IsSurrogate(ch))result.Append("\\\\u").Append(((int)ch).ToString("x4"));else result.Append(ch);}return result.Append('"').ToString();
 }
 static string ImageName(string image) {return image.Substring(image.LastIndexOf('\\\\')+1);}
 static string LocalLegacyTicks(long created){return (DateTime.FromFileTime(created).Ticks/10*10).ToString();}
 internal static string Image(IntPtr handle) {
  int length=32768;StringBuilder image=new StringBuilder(length);
  if(!QueryFullProcessImageNameW(handle,0,image,ref length)) {
   image.Clear();length=32768;
   if(!QueryFullProcessImageNameW(handle,1,image,ref length))throw new InvalidOperationException("native process image unavailable");
  }
  return image.ToString();
 }
                                                    
 static string HostImage(string image,string host) {
  string name=ImageName(image),official=host+".exe",prefix=official+".old.";
  if(String.Equals(name,official,StringComparison.OrdinalIgnoreCase))return image;
  if(!name.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)||name.Length==prefix.Length)return null;
  for(int i=prefix.Length;i<name.Length;i++)if(name[i]<'0'||name[i]>'9')return null;
  string current=image.Substring(0,image.Length-name.Length)+official;
  return current;
 }
 static string LaunchImage(string image) {
  foreach(string host in new string[]{"claude","codex"}){string candidate=HostImage(image,host);if(candidate!=null)return candidate;}
  return image;
 }
 static int Ancestors(string[] args) {
  uint pid;int depth;
  if(args.Length!=3||!UInt32.TryParse(args[1],out pid)||pid==0||!Int32.TryParse(args[2],out depth)||depth<1)throw new ArgumentException("invalid ancestry request");
  List<HeldProcess> rows=new List<HeldProcess>();List<IntPtr> handles=new List<IntPtr>();HashSet<uint> seen=new HashSet<uint>();
  bool complete=false;string reason="depth";
  try {
   long childCreated=Int64.MaxValue;
   while(pid>0&&rows.Count<depth) {
                                                        
    if(!seen.Add(pid)){complete=true;reason="parent_reused";break;}
                              
    IntPtr handle=OpenProcess(0x101000,false,pid);
    if(handle==IntPtr.Zero){if(Marshal.GetLastWin32Error()==87){complete=true;reason=rows.Count==0?"missing":"parent_missing";}else reason="access";break;}
    handles.Add(handle);Basic info;int returned;long created,exited,kernel,user;
    if(NtQueryInformationProcess(handle,0,out info,Marshal.SizeOf(typeof(Basic)),out returned)!=0||!GetProcessTimes(handle,out created,out exited,out kernel,out user)){reason="query";break;}
    if(info.pid.ToUInt64()!=pid||info.parent.ToUInt64()>Int32.MaxValue)throw new InvalidOperationException("native ancestry identity changed");
    if(WaitForSingleObject(handle,0)!=258){complete=true;reason=rows.Count==0?"missing":"parent_missing";handles.RemoveAt(handles.Count-1);CloseHandle(handle);break;}
                                                 
    if(created>childCreated){complete=true;reason="parent_reused";handles.RemoveAt(handles.Count-1);CloseHandle(handle);break;}
    string image;try{image=Image(handle);}catch(InvalidOperationException){reason="image";break;}
    rows.Add(new HeldProcess{pid=pid,parent=(uint)info.parent.ToUInt64(),created=created,handle=handle,image=image,launchImage=LaunchImage(image)});
    childCreated=created;pid=(uint)info.parent.ToUInt64();
   }
   if(pid==0){complete=true;reason="root";}
   for(int index=0;index<handles.Count;index++){
    uint state=WaitForSingleObject(handles[index],0);
    if(state==258)continue;
    if(index<rows.Count)rows.RemoveRange(index,rows.Count-index);
    complete=state==0;reason=complete?(rows.Count==0?"missing":"parent_missing"):"query";break;
   }
   List<string> result=new List<string>();
   foreach(HeldProcess row in rows)result.Add("{\\"pid\\":"+row.pid+",\\"parentPid\\":"+row.parent+",\\"name\\":"+Json(ImageName(row.launchImage))+",\\"image\\":"+Json(row.image)+",\\"launchImage\\":"+Json(row.launchImage)+",\\"startedAt\\":"+Json(row.created.ToString())+",\\"procStart\\":"+Json(LocalLegacyTicks(row.created))+",\\"procStartFt\\":"+Json(row.created.ToString())+"}");
   Console.Write("{\\"ancestors\\":["+String.Join(",",result.ToArray())+"],\\"complete\\":"+(complete?"true":"false")+",\\"reason\\":"+Json(reason)+"}");return 0;
  }finally{foreach(IntPtr handle in handles)CloseHandle(handle);}
 }
 static int Probe(string[] args) {
  List<string> rows=new List<string>();
  for(int index=1;index<args.Length;index++) {
   uint pid;if(!UInt32.TryParse(args[index],out pid)||pid==0)continue;
   IntPtr handle=OpenProcess(0x101000,false,pid);
   if(handle==IntPtr.Zero){if(Marshal.GetLastWin32Error()==87)rows.Add("{\\"pid\\":"+pid+",\\"missing\\":true}");continue;}
   try {
    long created,exited,kernel,user;
    if(WaitForSingleObject(handle,0)==0){rows.Add("{\\"pid\\":"+pid+",\\"missing\\":true}");continue;}
    if(!GetProcessTimes(handle,out created,out exited,out kernel,out user))continue;
    uint state=WaitForSingleObject(handle,0);
    if(state==0){rows.Add("{\\"pid\\":"+pid+",\\"missing\\":true}");continue;}
    if(state!=258)continue;
    rows.Add("{\\"pid\\":"+pid+",\\"generation\\":"+Json(created.ToString())+",\\"ticks\\":"+Json(DateTime.FromFileTimeUtc(created).Ticks.ToString())+",\\"localTicks\\":"+Json(LocalLegacyTicks(created))+"}");
   }finally{CloseHandle(handle);}
  }
  Console.Write("["+String.Join(",",rows.ToArray())+"]");return 0;
 }
 static int Stop(string[] args) {
  uint pid,timeout;long generation,deadline=0;
  if((args.Length!=4&&args.Length!=5)||!UInt32.TryParse(args[1],out pid)||pid==0||!Int64.TryParse(args[2],out generation)||!UInt32.TryParse(args[3],out timeout)
    ||(args.Length==5&&!Int64.TryParse(args[4],out deadline)))throw new ArgumentException("invalid stop request");
  IntPtr handle=OpenProcess(0x101000,false,pid),termination=IntPtr.Zero;
  if(handle==IntPtr.Zero){if(Marshal.GetLastWin32Error()==87){Console.Write("\\"dead\\"");return 0;}throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
  try {
   long created,exited,kernel,user;
   if(!GetProcessTimes(handle,out created,out exited,out kernel,out user))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
   uint initial=WaitForSingleObject(handle,0);
   if(created!=generation||initial==0){Console.Write("\\"dead\\"");return 0;}
   if(initial!=258)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
                                              
   if(!DuplicateHandle(GetCurrentProcess(),handle,GetCurrentProcess(),out termination,1,false,0))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
   if(deadline!=0&&DateTime.UtcNow.ToFileTimeUtc()>=deadline){Console.Write("\\"pending\\"");return 0;}
   if(!TerminateProcess(termination,1)){int error=Marshal.GetLastWin32Error();if(error!=5)throw new System.ComponentModel.Win32Exception(error);}
   uint state=WaitForSingleObject(handle,timeout);
   if(state!=0&&state!=258)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
   Console.Write(state==0?"\\"dead\\"":"\\"pending\\"");return 0;
  }finally{if(termination!=IntPtr.Zero)CloseHandle(termination);CloseHandle(handle);}
 }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObjectW(uint access,bool inherit,string name);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr data,uint size,out uint returned);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool inside);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 static List<HeldProcess> JobMembers(IntPtr job,uint rootPid,long generation) {
  List<HeldProcess> rows=new List<HeldProcess>();int size=4096;
  try {
   for(;;) {
    IntPtr data=Marshal.AllocHGlobal(size);
    try {
     uint returned;
     if(!QueryInformationJobObject(job,3,data,(uint)size,out returned)){if(Marshal.GetLastWin32Error()==234){size*=2;continue;}throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
     int count=Marshal.ReadInt32(data,4);
     for(int i=0;i<count;i++) {
      uint pid=(uint)Marshal.ReadIntPtr(data,8+i*IntPtr.Size).ToInt64();IntPtr handle=OpenProcess(0x101000,false,pid);
      if(handle==IntPtr.Zero){if(Marshal.GetLastWin32Error()==87)continue;throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
      bool keep=false;
      try {
       bool inside;long created,exited,kernel,user;Basic info;int needed;
       if(WaitForSingleObject(handle,0)==0)continue;
       if(!IsProcessInJob(handle,job,out inside))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
       if(!inside)continue;
       if(!GetProcessTimes(handle,out created,out exited,out kernel,out user)||NtQueryInformationProcess(handle,0,out info,Marshal.SizeOf(typeof(Basic)),out needed)!=0)throw new InvalidOperationException("job member identity unavailable");
       if(pid==rootPid&&created!=generation)throw new InvalidOperationException("job root generation changed");
       string image;try{image=Image(handle);}catch(InvalidOperationException){if(WaitForSingleObject(handle,0)==0)continue;throw;}
       rows.Add(new HeldProcess{pid=pid,parent=(uint)info.parent.ToUInt64(),created=created,handle=handle,image=image,launchImage=LaunchImage(image)});keep=true;
      }finally{if(!keep)CloseHandle(handle);}
     }
     return rows;
    }finally{Marshal.FreeHGlobal(data);}
   }
  }catch{foreach(HeldProcess row in rows)CloseHandle(row.handle);throw;}
 }
 static int Job(string[] args) {
  uint pid;long generation;
  if(args.Length<4||!UInt32.TryParse(args[2],out pid)||!Int64.TryParse(args[3],out generation))throw new ArgumentException("invalid job request");
  bool stop=args[0]=="job-stop",state=args[0]=="job-state";IntPtr job=OpenJobObjectW(stop?12u:4u,false,args[1]);
  if(job==IntPtr.Zero){if(Marshal.GetLastWin32Error()==2)throw new InvalidOperationException("job_holder_missing");throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
  List<HeldProcess> rows=null;IntPtr holder=IntPtr.Zero,root=IntPtr.Zero;
  try {
   if(state){
    if(args.Length!=6)throw new ArgumentException("invalid job holder request");
    holder=NxJobHolder.Identity(UInt32.Parse(args[4]),Int64.Parse(args[5]));
    if(holder==IntPtr.Zero||WaitForSingleObject(holder,0)!=258)throw new InvalidOperationException("job_holder_missing");
    Console.Write(NxJobHolder.Empty(job)?"\\"dead\\"":"\\"alive\\"");return 0;
   }
   if(stop){
    uint timeout;
    if((args.Length!=5&&args.Length!=7)||!UInt32.TryParse(args[4],out timeout))throw new ArgumentException("invalid job timeout");
    bool inside;
    if(!IsProcessInJob(GetCurrentProcess(),job,out inside))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    if(inside)throw new InvalidOperationException("job_contains_caller");
    if(args.Length==7){
                                                
     holder=NxJobHolder.Identity(UInt32.Parse(args[5]),Int64.Parse(args[6]));
     if(holder==IntPtr.Zero||WaitForSingleObject(holder,0)!=258)throw new InvalidOperationException("job_holder_missing");
    }
    root=OpenProcess(0x101000,false,pid);
    if(root!=IntPtr.Zero){
     long created,exited,kernel,user;
     if(!GetProcessTimes(root,out created,out exited,out kernel,out user)||!IsProcessInJob(root,job,out inside))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
     if(inside&&created!=generation||holder==IntPtr.Zero&&(!inside||created!=generation))
      throw new InvalidOperationException("job root generation changed");
    }else if(holder==IntPtr.Zero)throw new InvalidOperationException("job root generation unavailable");
    if(!TerminateJobObject(job,1))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    var elapsed=System.Diagnostics.Stopwatch.StartNew();
                                  
    while(!NxJobHolder.Empty(job)){
     if(elapsed.ElapsedMilliseconds>=timeout){Console.Write("\\"pending\\"");return 0;}
     System.Threading.Thread.Sleep(10);
    }
    Console.Write("\\"dead\\"");return 0;
   }
   rows=JobMembers(job,pid,generation);
   List<string> result=new List<string>();
   foreach(HeldProcess row in rows)if(WaitForSingleObject(row.handle,0)==258)result.Add("{\\"pid\\":"+row.pid+",\\"parentPid\\":"+row.parent+",\\"name\\":"+Json(ImageName(row.launchImage))+",\\"image\\":"+Json(row.image)+",\\"launchImage\\":"+Json(row.launchImage)+",\\"startedAt\\":"+Json(row.created.ToString())+",\\"procStartFt\\":"+Json(row.created.ToString())+"}");
   if(result.Count==0&&!NxJobHolder.Empty(job))throw new InvalidOperationException("job members changed during observation");
   Console.Write("["+String.Join(",",result.ToArray())+"]");return 0;
  }finally{if(rows!=null)foreach(HeldProcess row in rows)CloseHandle(row.handle);if(holder!=IntPtr.Zero)CloseHandle(holder);if(root!=IntPtr.Zero)CloseHandle(root);CloseHandle(job);}
 }
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr GetStdHandle(int id);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool WriteFile(IntPtr handle,IntPtr bytes,uint count,out uint written,IntPtr overlapped);
 public static int Main(string[] args) {
  if(args.Length>0&&args[0]=="run")return NxOwnedCommand.Run(args);
  Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
  if(args.Length==2&&args[0]=="background")return NxBackground.Run(args[1]);
  if(args.Length>=2&&args[0]=="read-result"){
   if(args[1]!="probe"&&args[1]!="ancestors"&&args[1]!="process"&&args[1]!="job-members"&&args[1]!="job-state"
    &&args[1]!="codex"&&args[1]!="claude"&&args[1]!="codex-hook"&&args[1]!="claude-hook"&&args[1]!="broker-pipe-owner"&&args[1]!="file-owners")return 1;
   TextWriter originalOutput=Console.Out;
   using(StringWriter result=new StringWriter()){
    int code;Console.SetOut(result);
    try{code=Execute(new List<string>(args).GetRange(1,args.Length-1).ToArray());}finally{Console.SetOut(originalOutput);}
    if(code!=0)return code;
                                           
    try{
     byte[] bytes=new UTF8Encoding(false).GetBytes(result.ToString()+"\\nNXBRIDGE_READ_COMPLETE\\n");
     if(bytes.Length>16*1024*1024)throw new IOException("native process snapshot too large");
     IntPtr stdout=GetStdHandle(-11);GCHandle pinned=GCHandle.Alloc(bytes,GCHandleType.Pinned);
     try{
      for(int offset=0;offset<bytes.Length;){
       uint written,count=(uint)Math.Min(bytes.Length-offset,32768);
       if(!WriteFile(stdout,IntPtr.Add(pinned.AddrOfPinnedObject(),offset),count,out written,IntPtr.Zero)||written==0||written>count)
        throw new IOException("native process snapshot write incomplete");
       offset+=(int)written;
      }
     }finally{pinned.Free();}
    }catch(Exception error){Console.Error.WriteLine(error.Message);return 1;}
    return 0;
   }
  }
  if(args.Length!=1||args[0]!="serve")return Execute(args);
                                            
  TextWriter output=Console.Out,errors=Console.Error;string line;
  while((line=Console.ReadLine())!=null){
   string[] parts=line.Split(' ');int id;
   if(parts.Length!=3||!Int32.TryParse(parts[0],out id))return 1;
   using(StringWriter result=new StringWriter())using(StringWriter error=new StringWriter()){
    int code;Console.SetOut(result);Console.SetError(error);
    try{code=Execute(new string[]{parts[1],parts[2]});}finally{Console.SetOut(output);Console.SetError(errors);}
    output.WriteLine("{\\"id\\":"+id+",\\"result\\":"+(code==0?result.ToString():"null")+",\\"error\\":"+(code==0?"null":Json(error.ToString().Trim()))+"}");output.Flush();
   }
  }
  return 0;
 }
 static int Execute(string[] args) {
  List<IntPtr> handles=new List<IntPtr>();bool exact=false;const string exactProcessMissing="native exact process missing";
  try {
   if(args.Length>0&&args[0]=="probe")return Probe(args);
   if(args.Length==4&&args[0]=="directory-acl"){NxDirectorySecurity.Protect(args[1],args[2]=="medium",args[3]=="recursive");return 0;}
   if(args.Length==2&&args[0]=="file-owners")return NxFileOwners.Run(args[1]);
   if(args.Length>0&&args[0]=="stop")return Stop(args);
   if(args.Length>0&&args[0]=="job-attach")return NxOwnedCommand.Attach(args);
   if(args.Length>0&&args[0]=="job-hold")return NxJobHolder.Run(args);
   if(args.Length>0&&args[0]=="job-root")return NxJobHolder.Declare(args);
   if(args.Length>0&&(args[0]=="job-members"||args[0]=="job-stop"||args[0]=="job-state"))return Job(args);
   if(args.Length>0&&args[0]=="ancestors")return Ancestors(args);
   if(args.Length==5&&args[0]=="broker-pipe-owner")return NxBrokerPipeOwner.Query(args);
   string host=args.Length==2?args[0]:"codex";bool hook=host=="codex-hook"||host=="claude-hook";if(hook)host=host.Substring(0,host.Length-5);exact=host=="process";if(!exact&&host!="codex"&&host!="claude")throw new ArgumentException("invalid native host");
   uint pid;if((args.Length!=1&&args.Length!=2)||!UInt32.TryParse(args[args.Length-1],out pid)||pid==0)throw new ArgumentException("invalid ancestor pid");
   HashSet<uint> seen=new HashSet<uint>();long childCreated=Int64.MaxValue;
   for(int depth=0;depth<(exact?1:hook?11:10)&&pid>0&&seen.Add(pid);depth++) {
    IntPtr handle=OpenProcess(0x101000,false,pid);if(handle==IntPtr.Zero)throw new InvalidOperationException(exact&&Marshal.GetLastWin32Error()==87?exactProcessMissing:"native ancestor handle unavailable");handles.Add(handle);
    Basic info;int returned;long created,exited,kernel,user;
    if(NtQueryInformationProcess(handle,0,out info,Marshal.SizeOf(typeof(Basic)),out returned)!=0||info.pid.ToUInt64()!=pid||info.parent.ToUInt64()>Int32.MaxValue)throw new InvalidOperationException("native ancestor information unavailable");
    if(!GetProcessTimes(handle,out created,out exited,out kernel,out user)||created>childCreated||WaitForSingleObject(handle,0)!=258)throw new InvalidOperationException("native ancestor generation changed");
    string image=Image(handle),launch=exact?LaunchImage(image):hook&&depth==0?null:HostImage(image,host);
    if(launch!=null) {
     string command=Command(handle);foreach(IntPtr ancestor in handles)if(WaitForSingleObject(ancestor,0)!=258)throw new InvalidOperationException("native ancestor exited during query");
     Console.Write("{\\"pid\\":"+pid+",\\"parentPid\\":"+info.parent.ToUInt64()+",\\"image\\":"+Json(image)+",\\"launchImage\\":"+Json(launch)+",\\"procStart\\":"+Json(created.ToString())+",\\"procStartTicks\\":"+Json(LocalLegacyTicks(created))+",\\"commandLine\\":"+Json(command)+"}");return 0;
    }
    childCreated=created;pid=(uint)info.parent.ToUInt64();
   }
   throw new InvalidOperationException("native host ancestor not found");
  }catch(Exception error){
                                             
   Console.Error.WriteLine(exact&&handles.Count!=0&&WaitForSingleObject(handles[0],0)==0?exactProcessMissing:error.Message);return 1;
  }
  finally{foreach(IntPtr handle in handles)CloseHandle(handle);}
 }
}
                         
static class NxBrokerPipeOwner {
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe,out uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr process,uint milliseconds);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
 public static int Query(string[] args) {
  uint expected=UInt32.Parse(args[2]);long started=Int64.Parse(args[3]);int timeout=Int32.Parse(args[4]);
  if(args[1].Length==0){Console.Write(SameUser(expected,started)?"true":"false");return 0;}
  bool verified=false;
  using(var pipe=new System.IO.Pipes.NamedPipeClientStream(".",args[1],System.IO.Pipes.PipeDirection.InOut,System.IO.Pipes.PipeOptions.None,System.Security.Principal.TokenImpersonationLevel.Anonymous)) {
   pipe.Connect(timeout);
   uint pid;if(!GetNamedPipeServerProcessId(pipe.SafePipeHandle,out pid))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
   verified=pid==expected&&SameUser(pid,started);
  }
  Console.Write(verified?"true":"false");return 0;
 }
 static bool SameUser(uint pid,long started){
  IntPtr process=OpenProcess(0x101000,false,pid),token=IntPtr.Zero;
  if(process==IntPtr.Zero)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  try{
   long created,exited,kernel,user;
   if(!GetProcessTimes(process,out created,out exited,out kernel,out user)||!OpenProcessToken(process,8,out token))
    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
   using(var actual=new System.Security.Principal.WindowsIdentity(token))
   using(var own=System.Security.Principal.WindowsIdentity.GetCurrent()){
    return created==started&&actual.User.Equals(own.User)&&WaitForSingleObject(process,0)==258;
   }
  }finally{if(token!=IntPtr.Zero)CloseHandle(token);CloseHandle(process);}
 }
}
                                                   
public static class NxOwnedCommand {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {public int cb;public string reserved,desktop,title;public int x,y,width,height,xchars,ychars,fill,flags;public short show,reservedSize;public IntPtr reservedBytes,input,output,error;}
 [StructLayout(LayoutKind.Sequential)] struct StartupEx {public Startup startup;public IntPtr attributes;}
 [StructLayout(LayoutKind.Sequential)] struct Info {public IntPtr process,thread;public uint pid,tid;}
 [StructLayout(LayoutKind.Sequential)] struct Basic {public IntPtr reserved1,peb,reserved2a,reserved2b;public UIntPtr pid,parent;}
 [StructLayout(LayoutKind.Sequential)] struct JobBasic {public long processTime,jobTime;public uint flags;public UIntPtr min,max;public uint count;public UIntPtr affinity;public uint priority,scheduling;}
 [StructLayout(LayoutKind.Sequential)] struct JobIo {public ulong r,w,o,rb,wb,ob;}
 [StructLayout(LayoutKind.Sequential)] struct JobLimits {public JobBasic basic;public JobIo io;public UIntPtr process,job,peakProcess,peakJob;}
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr environment,string cwd,ref StartupEx startup,out Info info);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
 [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attributes,string name);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint QueryDosDeviceW(string device,StringBuilder target,int length);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,IntPtr data,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr data,uint size,out uint returned);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool inside);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
 [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(IntPtr source,IntPtr handle,IntPtr target,out IntPtr duplicate,uint access,bool inherit,uint options);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForMultipleObjects(uint count,IntPtr[] handles,bool all,uint milliseconds);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle handle,out uint pid);
 [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process,int kind,out Basic info,int size,out int returned);
 static Exception NativeError() {return new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
 static void Confirm(Stream status) {int value;do{value=status.ReadByte();if(value<0)throw new InvalidOperationException("command owner pipe closed");}while(value!=10);}
 static bool SystemConsoleHost(string image) {
  string expected=Path.Combine(Environment.SystemDirectory,"conhost.exe");
  if(String.Equals(image,expected,StringComparison.OrdinalIgnoreCase))return true;
                                                
  string root=Path.GetPathRoot(expected);StringBuilder device=new StringBuilder(32768);
  return QueryDosDeviceW(root.TrimEnd('\\\\'),device,device.Capacity)!=0&&String.Equals(image,device.ToString()+expected.Substring(root.Length-1),StringComparison.OrdinalIgnoreCase);
 }
 static bool SettleJob(IntPtr job,IntPtr parent) {
                                                             
  IntPtr accounting=Marshal.AllocHGlobal(48);System.Diagnostics.Stopwatch elapsed=System.Diagnostics.Stopwatch.StartNew();
  try{for(;;){
   if(WaitForSingleObject(parent,0)==0)return false;
   uint returned;if(!QueryInformationJobObject(job,1,accounting,48,out returned))throw NativeError();
   if(Marshal.ReadInt32(accounting,40)==0)return true;
   int remaining=2000-(int)elapsed.ElapsedMilliseconds;if(remaining<=0)return true;
   if(WaitForSingleObject(parent,(uint)Math.Min(50,remaining))==0)return false;
  }}finally{Marshal.FreeHGlobal(accounting);}
 }
 static string Survivors(IntPtr job) {
  int size=256;
  for(;;){IntPtr data=Marshal.AllocHGlobal(size);try{
   uint returned;if(!QueryInformationJobObject(job,3,data,(uint)size,out returned)){if(Marshal.GetLastWin32Error()==234){size*=2;continue;}throw NativeError();}
   List<string> images=new List<string>();int count=Marshal.ReadInt32(data,4);
   for(int index=0;index<count;index++){
    uint pid=(uint)Marshal.ReadIntPtr(data,8+index*IntPtr.Size).ToInt64();IntPtr process=OpenProcess(0x101000,false,pid);if(process==IntPtr.Zero)continue;
    try{
     bool inside;if(!IsProcessInJob(process,job,out inside)||!inside||WaitForSingleObject(process,0)!=258)continue;
     string image;try{image=NxHookIdentity.Image(process);}catch(InvalidOperationException){if(WaitForSingleObject(process,0)==0)continue;throw;}
     if(!SystemConsoleHost(image))images.Add(NxHookIdentity.Json(image.Substring(image.LastIndexOf('\\\\')+1)));
    }finally{CloseHandle(process);}
   }
   return "["+String.Join(",",images.ToArray())+"]";
  }finally{Marshal.FreeHGlobal(data);}}
 }
 internal static string Argument(string value) {
  StringBuilder result=new StringBuilder("\\"");int slashes=0;
  foreach(char ch in value){if(ch=='\\\\'){slashes++;continue;}if(ch=='"'){result.Append('\\\\',slashes*2+1).Append(ch);slashes=0;continue;}result.Append('\\\\',slashes).Append(ch);slashes=0;}
  return result.Append('\\\\',slashes*2).Append('"').ToString();
 }
                                            
 public static int Attach(string[] args) {
  uint pid;long generation;
  if(args.Length!=4||!UInt32.TryParse(args[1],out pid)||!Int64.TryParse(args[2],out generation))throw new ArgumentException("invalid gated child");
  IntPtr child=OpenProcess(0x101101,false,pid);if(child==IntPtr.Zero)throw NativeError();IntPtr job=IntPtr.Zero;
  try {
   Basic own,target;int returned;long created,exited,kernel,user;
   if(NtQueryInformationProcess(GetCurrentProcess(),0,out own,Marshal.SizeOf(typeof(Basic)),out returned)!=0||NtQueryInformationProcess(child,0,out target,Marshal.SizeOf(typeof(Basic)),out returned)!=0||target.parent!=own.parent)throw new InvalidOperationException("gated child is not caller's direct child");
   if(!GetProcessTimes(child,out created,out exited,out kernel,out user)||created!=generation||WaitForSingleObject(child,0)!=258)throw new InvalidOperationException("gated child generation changed");
   string name="Global\\\\nxbridge-job-"+Guid.NewGuid().ToString("N");job=NxJobHolder.CreateJob(name);
   JobLimits limits=new JobLimits();limits.basic.flags=0x0800;int size=Marshal.SizeOf(typeof(JobLimits));IntPtr data=Marshal.AllocHGlobal(size);
   try{Marshal.StructureToPtr(limits,data,false);if(!SetInformationJobObject(job,9,data,(uint)size))throw NativeError();}finally{Marshal.FreeHGlobal(data);}
   if(!AssignProcessToJobObject(job,child))throw NativeError();Console.Write(NxJobHolder.LaunchAttached(name,pid,generation,args[3]));return 0;
  }finally{if(job!=IntPtr.Zero)CloseHandle(job);CloseHandle(child);}
 }
 public static int Run(string[] args) {
  IntPtr job=IntPtr.Zero,parent=IntPtr.Zero,attributes=IntPtr.Zero,list=IntPtr.Zero,jobList=IntPtr.Zero;Info child=new Info();bool initialized=false,assigned=false;string phase="ownership";
  System.IO.Pipes.NamedPipeClientStream status=null;StreamWriter report=null;
  List<IntPtr> inherited=new List<IntPtr>();
  try {
   uint parentPid;if(args.Length<4||!UInt32.TryParse(args[1],out parentPid)||parentPid==0)throw new ArgumentException("invalid command owner");
   status=new System.IO.Pipes.NamedPipeClientStream(".",args[2],System.IO.Pipes.PipeDirection.InOut,System.IO.Pipes.PipeOptions.None,System.Security.Principal.TokenImpersonationLevel.Anonymous);status.Connect(10000);
   uint ownerPid;if(!GetNamedPipeServerProcessId(status.SafePipeHandle,out ownerPid))throw NativeError();
   if(ownerPid!=parentPid)throw new InvalidOperationException("command owner pipe changed");
   Basic own;int returned;IntPtr current=GetCurrentProcess();
   if(NtQueryInformationProcess(current,0,out own,Marshal.SizeOf(typeof(Basic)),out returned)!=0||own.parent.ToUInt64()!=parentPid)throw new InvalidOperationException("command owner changed");
   parent=OpenProcess(0x101000,false,parentPid);if(parent==IntPtr.Zero)throw NativeError();
   long parentCreated,ownCreated,exited,kernel,user;
   if(!GetProcessTimes(parent,out parentCreated,out exited,out kernel,out user)||!GetProcessTimes(current,out ownCreated,out exited,out kernel,out user)||parentCreated>ownCreated||WaitForSingleObject(parent,0)!=258)throw new InvalidOperationException("command owner exited");
   report=new StreamWriter(status,new UTF8Encoding(false));report.AutoFlush=true;
   job=CreateJobObjectW(IntPtr.Zero,null);if(job==IntPtr.Zero)throw NativeError();
   JobLimits limits=new JobLimits();limits.basic.flags=0x2000;
   int size=Marshal.SizeOf(typeof(JobLimits));IntPtr data=Marshal.AllocHGlobal(size);
   try {Marshal.StructureToPtr(limits,data,false);if(!SetInformationJobObject(job,9,data,(uint)size))throw NativeError();}finally{Marshal.FreeHGlobal(data);}
   StartupEx startup=new StartupEx();startup.startup.cb=Marshal.SizeOf(typeof(StartupEx));startup.startup.flags=0x100;
   foreach(int kind in new int[]{-10,-11,-12}){IntPtr handle;if(!DuplicateHandle(current,GetStdHandle(kind),current,out handle,0,true,2))throw NativeError();inherited.Add(handle);}
   startup.startup.input=inherited[0];startup.startup.output=inherited[1];startup.startup.error=inherited[2];
   IntPtr needed=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref needed);attributes=Marshal.AllocHGlobal(needed);
   if(!InitializeProcThreadAttributeList(attributes,2,0,ref needed))throw NativeError();initialized=true;
   list=Marshal.AllocHGlobal(IntPtr.Size*3);for(int index=0;index<3;index++)Marshal.WriteIntPtr(list,index*IntPtr.Size,inherited[index]);
   if(!UpdateProcThreadAttribute(attributes,0,new IntPtr(0x20002),list,new IntPtr(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero))throw NativeError();startup.attributes=attributes;
                                                          
   jobList=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(jobList,job);
   if(!UpdateProcThreadAttribute(attributes,0,new IntPtr(0x2000d),jobList,new IntPtr(IntPtr.Size),IntPtr.Zero,IntPtr.Zero))throw NativeError();
   StringBuilder command=new StringBuilder();for(int index=3;index<args.Length;index++){if(index>3)command.Append(' ');command.Append(Argument(args[index]));}
   phase="spawn";if(!CreateProcessW(args[3],command,IntPtr.Zero,IntPtr.Zero,true,0x08000000|0x00000004|0x00080000,IntPtr.Zero,null,ref startup,out child))throw NativeError();phase="ownership";
   assigned=true;
   if(WaitForSingleObject(parent,0)!=258)throw new InvalidOperationException("command owner exited before resume");
   report.WriteLine("{\\"kind\\":\\"started\\"}");Confirm(status);
   if(ResumeThread(child.thread)==0xffffffff)throw NativeError();
   uint wait=WaitForMultipleObjects(2,new IntPtr[]{child.process,parent},false,0xffffffff);
   if(wait>1)throw NativeError();
   if(wait==1){if(!TerminateJobObject(job,1))throw NativeError();return 1;}
   uint code;if(!GetExitCodeProcess(child.process,out code))throw NativeError();
   if(!SettleJob(job,parent)){if(!TerminateJobObject(job,1))throw NativeError();return 1;}
   string survivors=Survivors(job);if(survivors!="[]"){report.WriteLine("{\\"kind\\":\\"survivors\\",\\"images\\":"+survivors+"}");Confirm(status);}
                                            
   if(!TerminateJobObject(job,code))throw NativeError();return unchecked((int)code);
  }catch(Exception error){
   try{if(report!=null){System.ComponentModel.Win32Exception native=error as System.ComponentModel.Win32Exception;report.WriteLine("{\\"kind\\":"+NxHookIdentity.Json(phase)+",\\"code\\":"+(native!=null?native.NativeErrorCode:0)+",\\"command\\":"+NxHookIdentity.Json(args[3])+",\\"message\\":"+NxHookIdentity.Json(error.Message)+"}");Confirm(status);}}
   catch{}Console.Error.WriteLine("nxbridge command ownership: "+error.Message);return 125;
  }
  finally {
   if(child.process!=IntPtr.Zero&&!assigned){TerminateProcess(child.process,1);WaitForSingleObject(child.process,5000);}
   if(job!=IntPtr.Zero)CloseHandle(job);
   if(child.process!=IntPtr.Zero)CloseHandle(child.process);if(child.thread!=IntPtr.Zero)CloseHandle(child.thread);
   if(parent!=IntPtr.Zero)CloseHandle(parent);foreach(IntPtr handle in inherited)CloseHandle(handle);
   if(report!=null)report.Dispose();else if(status!=null)status.Dispose();
   if(initialized)DeleteProcThreadAttributeList(attributes);if(attributes!=IntPtr.Zero)Marshal.FreeHGlobal(attributes);if(list!=IntPtr.Zero)Marshal.FreeHGlobal(list);if(jobList!=IntPtr.Zero)Marshal.FreeHGlobal(jobList);
  }
 }
}
public sealed class NxBackground : IDisposable {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct Startup {
    public int cb; public string reserved, desktop, title;
    public int x,y,width,height,xchars,ychars,fill,flags; public short show,reservedSize;
    public IntPtr reservedBytes,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)] struct StartupEx {public Startup startup;public IntPtr attributes;}
  [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {public IntPtr process,thread;public uint pid,tid;}
  [StructLayout(LayoutKind.Sequential)] struct Security {public int length;public IntPtr descriptor;[MarshalAs(UnmanagedType.Bool)]public bool inherit;}
  [StructLayout(LayoutKind.Sequential)] struct JobBasic {public long processTime,jobTime;public uint flags;public UIntPtr min,max;public uint count;public UIntPtr affinity;public uint priority,scheduling;}
  [StructLayout(LayoutKind.Sequential)] struct JobIo {public ulong r,w,o,rb,wb,ob;}
  [StructLayout(LayoutKind.Sequential)] struct JobLimits {public JobBasic basic;public JobIo io;public UIntPtr process,job,peakProcess,peakJob;}
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr environment,string cwd,ref StartupEx startup,out ProcessInfo info);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFileW(string name,uint access,uint share,ref Security security,uint creation,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool inside);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,IntPtr data,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr process,out long created,out long exited,out long kernel,out long user);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr process,uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForMultipleObjects(uint count,IntPtr[] handles,bool all,uint timeout);
  ProcessInfo info,holder; bool resumed,entryStarted;string completionFile;IntPtr guard;System.Threading.EventWaitHandle ready,commit;
  void GuardLimits(bool killOnClose) {
    JobLimits limits=new JobLimits();limits.basic.flags=0x0800u|(killOnClose?0x2000u:0u);
    int size=Marshal.SizeOf(typeof(JobLimits));IntPtr data=Marshal.AllocHGlobal(size);
    try {Marshal.StructureToPtr(limits,data,false);if(!SetInformationJobObject(guard,9,data,(uint)size))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
    finally {Marshal.FreeHGlobal(data);}
  }
  public uint Pid {get {return info.pid;}}
  public string Generation {get;private set;}
  public string JobName {get;private set;}
  public uint HolderPid {get {return holder.pid;}}
  public string HolderGeneration {get;private set;}
  public void Protect(string executable,bool handoff,string completion) {
    completionFile=completion;
    ready=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.ManualReset,JobName+"-ready");
    commit=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.ManualReset,JobName+"-commit");
    long own,exited,kernel,user;if(!GetProcessTimes(GetCurrentProcess(),out own,out exited,out kernel,out user))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    StartupEx startup=new StartupEx();startup.startup.cb=Marshal.SizeOf(typeof(Startup));
    string command=NxOwnedCommand.Argument(executable)+" job-hold "+NxOwnedCommand.Argument(JobName)+" "+info.pid+" "+Generation+" "+GetCurrentProcessId()+" "+own+" "+(handoff?"handoff":"direct")+" "+NxOwnedCommand.Argument(completion);
                                               
    if(!CreateProcessW(executable,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,false,0x01000000|0x08000000,IntPtr.Zero,null,ref startup,out holder))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    if(WaitForMultipleObjects(2,new IntPtr[]{ready.SafeWaitHandle.DangerousGetHandle(),holder.process},false,10000)!=0)throw new InvalidOperationException("job holder startup unconfirmed");
    long created;if(!GetProcessTimes(holder.process,out created,out exited,out kernel,out user))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());HolderGeneration=created.ToString();
  }
  public void Start(string app,string command,string cwd,string logfile) {
    IntPtr log=IntPtr.Zero,input=IntPtr.Zero,attributes=IntPtr.Zero,handles=IntPtr.Zero;bool initialized=false;
    try {
      Security security=new Security();security.length=Marshal.SizeOf(typeof(Security));security.inherit=true;
      log=CreateFileW(logfile,0x00000004,7,ref security,4,0x80,IntPtr.Zero);
      if(log==new IntPtr(-1))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      input=CreateFileW("NUL",0x80000000,7,ref security,3,0x80,IntPtr.Zero);
      if(input==new IntPtr(-1))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      StartupEx startup=new StartupEx();startup.startup.cb=Marshal.SizeOf(typeof(StartupEx));startup.startup.flags=0x100;startup.startup.input=input;startup.startup.output=log;startup.startup.error=log;
      JobName="Global\\\\nxbridge-job-"+Guid.NewGuid().ToString("N");
      guard=NxJobHolder.CreateJob(JobName);GuardLimits(true);
      IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,1,0,ref size);
      attributes=Marshal.AllocHGlobal(size);
      if(!InitializeProcThreadAttributeList(attributes,1,0,ref size))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      initialized=true;handles=Marshal.AllocHGlobal(IntPtr.Size*2);Marshal.WriteIntPtr(handles,input);Marshal.WriteIntPtr(handles,IntPtr.Size,log);
      if(!UpdateProcThreadAttribute(attributes,0,new IntPtr(0x00020002),handles,new IntPtr(IntPtr.Size*2),IntPtr.Zero,IntPtr.Zero))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      startup.attributes=attributes;
      if(!CreateProcessW(app,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,0x01000000|0x08000000|0x00000400|0x00000004|0x00080000,IntPtr.Zero,cwd,ref startup,out info))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      bool inside;
      if(!IsProcessInJob(info.process,IntPtr.Zero,out inside))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      if(inside)throw new InvalidOperationException("child remains in inherited Windows Job");
                                                    
                                               
      if(!AssignProcessToJobObject(guard,info.process))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      long created,exited,kernel,user;
      if(!GetProcessTimes(info.process,out created,out exited,out kernel,out user))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      Generation=created.ToString();
    }
    finally {if(initialized)DeleteProcThreadAttributeList(attributes);if(attributes!=IntPtr.Zero)Marshal.FreeHGlobal(attributes);if(handles!=IntPtr.Zero)Marshal.FreeHGlobal(handles);if(log!=IntPtr.Zero&&log!=new IntPtr(-1))CloseHandle(log);if(input!=IntPtr.Zero&&input!=new IntPtr(-1))CloseHandle(input);}
  }
  public void Resume() {
    if(holder.process!=IntPtr.Zero&&WaitForSingleObject(holder.process,0)!=258)throw new InvalidOperationException("job holder exited before commit");
    if(ResumeThread(info.thread)==0xffffffff)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    entryStarted=true;
                                                      
    GuardLimits(false);if(commit!=null)commit.Set();resumed=true;CloseHandle(guard);guard=IntPtr.Zero;
  }
  public void Dispose() {
    try {
      if(info.process!=IntPtr.Zero&&!resumed&&WaitForSingleObject(info.process,0)!=0){
        if(!TerminateProcess(info.process,1)){
          int error=Marshal.GetLastWin32Error();if(error!=5)throw new System.ComponentModel.Win32Exception(error);
        }
                                                            
        if(WaitForSingleObject(info.process,5000)!=0)throw new InvalidOperationException("suspended child exit unconfirmed");
      }
                                             
                                       
      if(!entryStarted&&HolderGeneration!=null&&NxJobHolder.Empty(guard))
        NxJobHolder.Complete(completionFile,JobName,HolderPid,Int64.Parse(HolderGeneration));
    } finally {
      if(guard!=IntPtr.Zero){CloseHandle(guard);guard=IntPtr.Zero;}
      if(info.process!=IntPtr.Zero){CloseHandle(info.process);info.process=IntPtr.Zero;}
      if(info.thread!=IntPtr.Zero){CloseHandle(info.thread);info.thread=IntPtr.Zero;}
      if(commit!=null){commit.Dispose();commit=null;}if(ready!=null){ready.Dispose();ready=null;}
      if(holder.process!=IntPtr.Zero){CloseHandle(holder.process);holder.process=IntPtr.Zero;}if(holder.thread!=IntPtr.Zero){CloseHandle(holder.thread);holder.thread=IntPtr.Zero;}
    }
  }

  public static int Run(string mode) {
                                                          
    string request=Console.ReadLine();if(String.IsNullOrEmpty(request)||request=="cancel")return 1;
    var launcher=new NxBackground();bool reported=false;int result=0;
    try{
      byte[] bytes=Convert.FromBase64String(request);char[] units=new char[bytes.Length/2];Buffer.BlockCopy(bytes,0,units,0,bytes.Length);
      string[] args=new string(units).Split('\\0');
      string app=args[3];
      var command=new StringBuilder();
      for(int index=3;index<args.Length;index++){if(index>3)command.Append(' ');command.Append(NxOwnedCommand.Argument(args[index]));}
      launcher.Start(app,command.ToString(),args[0],args[1]);
      string proof="{\\"pid\\":"+launcher.Pid+",\\"generation\\":"+NxHookIdentity.Json(launcher.Generation)+",\\"independent\\":true";
      if(mode=="probe"){
        launcher.Dispose();
        Console.WriteLine(proof+",\\"stopped\\":true}");Console.Out.Flush();
        return 0;
      }
      if(mode!="broker"){
        launcher.Protect(System.Reflection.Assembly.GetExecutingAssembly().Location,mode=="handoff",args[2]);
        proof+=",\\"job\\":"+NxHookIdentity.Json(launcher.JobName)+",\\"holder\\":{\\"pid\\":"+launcher.HolderPid+",\\"startedAt\\":"+NxHookIdentity.Json(launcher.HolderGeneration)+"}";
      }
      Console.WriteLine(proof+"}");Console.Out.Flush();reported=true;
      if(Console.ReadLine()!="resume")throw new InvalidOperationException("launch canceled before ownership commit");
      launcher.Resume();Console.WriteLine("{\\"resumed\\":true}");Console.Out.Flush();
    }catch(Exception error){
      if(!reported){Console.WriteLine("{\\"error\\":"+NxHookIdentity.Json(error.Message)+"}");Console.Out.Flush();}
      Console.Error.WriteLine(error.Message);result=1;
    }finally{
      try{launcher.Dispose();}catch(Exception error){Console.Error.WriteLine("child cleanup unconfirmed: "+error.Message);result=1;}
    }
    return result;
  }
}
public static class NxDirectorySecurity {
 [StructLayout(LayoutKind.Sequential)] struct Unicode {public ushort size,capacity;public IntPtr data;}
 [StructLayout(LayoutKind.Sequential)] struct ObjectAttributes {public int size;public IntPtr root,path;public uint flags;public IntPtr security,quality;}
 [StructLayout(LayoutKind.Sequential)] struct IoStatus {public IntPtr status,information;}
 [StructLayout(LayoutKind.Sequential,Pack=4)] struct Attributes {public uint attributes;public long created,accessed,written;public uint volume,sizeHigh,sizeLow,links,indexHigh,indexLow;}
 const uint DirectoryAttribute=0x10,ReparsePoint=0x400,ReadAttributes=0x80,ReadControl=0x20000,WriteOwner=0x80000,WriteDacl=0x40000,LabelSecurityInformation=16;
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateFileW(string path,uint access,uint share,IntPtr security,uint disposition,uint options,IntPtr template);
 [DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr handle,uint access,ref ObjectAttributes attributes,out IoStatus status,IntPtr size,uint fileAttributes,uint share,uint disposition,uint options,IntPtr ea,uint eaSize);
 [DllImport("ntdll.dll")] static extern int NtSetSecurityObject(IntPtr handle,uint information,IntPtr descriptor);
 [DllImport("ntdll.dll")] static extern uint RtlNtStatusToDosError(int status);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(IntPtr handle,out Attributes attributes);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandleEx(IntPtr handle,int info,IntPtr buffer,uint size);
 [DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string value,uint revision,out IntPtr descriptor,out uint size);
 [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr handle,int type,uint information,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
 [DllImport("advapi32.dll")] static extern bool GetSecurityDescriptorSacl(IntPtr descriptor,out bool present,out IntPtr sacl,out bool defaulted);
 [DllImport("advapi32.dll")] static extern bool GetAce(IntPtr acl,uint index,out IntPtr ace);
 [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 static Exception Error(int code){return new System.ComponentModel.Win32Exception(code);}
 static IntPtr Descriptor(string sddl){
  IntPtr result;uint size;
  if(!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl,1,out result,out size))throw Error(Marshal.GetLastWin32Error());
  return result;
 }
 static Attributes Info(IntPtr handle){
  Attributes value;if(!GetFileInformationByHandle(handle,out value))throw Error(Marshal.GetLastWin32Error());return value;
 }
 static IntPtr Child(IntPtr parent,string name,uint access,bool missingAllowed,bool tryReadLabel=false){
  var unicode=new Unicode(){size=checked((ushort)(name.Length*2)),capacity=checked((ushort)(name.Length*2+2)),data=Marshal.StringToHGlobalUni(name)};
  IntPtr text=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Unicode)));
  try{
   Marshal.StructureToPtr(unicode,text,false);
   var attributes=new ObjectAttributes(){size=Marshal.SizeOf(typeof(ObjectAttributes)),root=parent,path=text,flags=0x40};
   IntPtr handle;IoStatus status;
   access|=ReadAttributes|0x100000;
   int result=NtCreateFile(out handle,access|(tryReadLabel?ReadControl:0),ref attributes,out status,IntPtr.Zero,0,7,1,0x00200020,IntPtr.Zero,0);
                                      
   if(tryReadLabel&&(uint)result==0xC0000022u)
    result=NtCreateFile(out handle,access,ref attributes,out status,IntPtr.Zero,0,7,1,0x00200020,IntPtr.Zero,0);
   if(result>=0)return handle;
   int error=(int)RtlNtStatusToDosError(result);
                                   
   if(missingAllowed&&(error==2||error==3||(uint)result==0xC0000056u))return IntPtr.Zero;
   throw Error(error);
  }finally{Marshal.FreeHGlobal(text);Marshal.FreeHGlobal(unicode.data);}
 }
 static void Apply(IntPtr handle,uint information,IntPtr descriptor){
                                            
  int result=NtSetSecurityObject(handle,information,descriptor);if(result<0)throw Error((int)RtlNtStatusToDosError(result));
 }
 static IntPtr SingleAce(IntPtr acl){
  IntPtr ace;
                                       
  return acl!=IntPtr.Zero&&Marshal.ReadInt16(acl,4)==1&&GetAce(acl,0,out ace)?ace:IntPtr.Zero;
 }
 static bool SameLabel(IntPtr handle,IntPtr expected){
  IntPtr owner,group,dacl,sacl,current;
  uint result=GetSecurityInfo(handle,1,LabelSecurityInformation,out owner,out group,out dacl,out sacl,out current);
  try{
   IntPtr desiredSacl;bool present,defaulted;
   if(result!=0||!GetSecurityDescriptorSacl(expected,out present,out desiredSacl,out defaulted)||!present)return false;
   IntPtr actual=SingleAce(sacl),desired=SingleAce(desiredSacl);
   if(actual==IntPtr.Zero||desired==IntPtr.Zero)return false;
                                                    
   int size=(ushort)Marshal.ReadInt16(desired,2);
   if((ushort)Marshal.ReadInt16(actual,2)!=size)return false;
   for(int offset=0;offset<size;offset++)if(Marshal.ReadByte(actual,offset)!=Marshal.ReadByte(desired,offset))return false;
   return true;
  }finally{if(current!=IntPtr.Zero)LocalFree(current);}
 }
 static void ApplyLabel(IntPtr handle,IntPtr descriptor){
                                           
  if(!SameLabel(handle,descriptor))Apply(handle,LabelSecurityInformation,descriptor);
 }
 static void RelabelChildren(IntPtr directory,IntPtr directories,IntPtr files){
  const int size=32768;IntPtr buffer=Marshal.AllocHGlobal(size);
  try{
                                                       
   int kind=15;
   for(;;){
    if(!GetFileInformationByHandleEx(directory,kind,buffer,size)){
     int error=Marshal.GetLastWin32Error();if(error==18)return;throw Error(error);
    }
    kind=14;
    for(int offset=0;;){
     IntPtr row=IntPtr.Add(buffer,offset);int next=Marshal.ReadInt32(row),bytes=Marshal.ReadInt32(row,60);
     string name=Marshal.PtrToStringUni(IntPtr.Add(row,68),bytes/2);
     uint listed=(uint)Marshal.ReadInt32(row,56);
     if(name!="."&&name!=".."&&(listed&ReparsePoint)==0){
      bool directoryEntry=(listed&DirectoryAttribute)!=0;
      IntPtr child=Child(directory,name,WriteOwner|(directoryEntry?1u:0u),true,true);
      if(child!=IntPtr.Zero)try{
       Attributes actual=Info(child);
       if((actual.attributes&ReparsePoint)==0){
        if((actual.attributes&DirectoryAttribute)!=0){
         if(directoryEntry){ApplyLabel(child,directories);RelabelChildren(child,directories,files);}
                                        
        }else if(actual.links==1&&!String.Equals(Path.GetExtension(name),".exe",StringComparison.OrdinalIgnoreCase))ApplyLabel(child,files);
       }
      }finally{CloseHandle(child);}
     }
     if(next==0)break;offset+=next;
    }
   }
  }finally{Marshal.FreeHGlobal(buffer);}
 }
 public static void Protect(string value,bool medium,bool recursive){
  string path=Path.GetFullPath(value),volume=Path.GetPathRoot(path);
  string[] parts=path.Substring(volume.Length).Split(new char[]{'\\\\','/'},StringSplitOptions.RemoveEmptyEntries);
  if(parts.Length==0)throw new ArgumentException("refusing to change volume root security");
  IntPtr directory=CreateFileW(volume,ReadAttributes,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
  if(directory==new IntPtr(-1))throw Error(Marshal.GetLastWin32Error());
  IntPtr access=IntPtr.Zero,directories=IntPtr.Zero,files=IntPtr.Zero;
  try{
   for(int i=0;i<parts.Length;i++){
    bool last=i==parts.Length-1;
    IntPtr next=Child(directory,parts[i],last?WriteOwner|WriteDacl|(medium&&recursive?1u:0u):0u,false,last&&medium);
    CloseHandle(directory);directory=next;
    if((Info(directory).attributes&(DirectoryAttribute|ReparsePoint))!=DirectoryAttribute)
     throw new IOException("directory security target is not a plain directory: "+path);
   }
   string user=System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
   access=Descriptor("O:"+user+"D:P(A;OICI;FA;;;"+user+")");
   Apply(directory,0x80000005,access);
   if(medium){
    directories=Descriptor("S:(ML;CI;NW;;;ME)");ApplyLabel(directory,directories);
    if(recursive){files=Descriptor("S:(ML;;NW;;;ME)");RelabelChildren(directory,directories,files);}
   }
  }finally{
   CloseHandle(directory);
   foreach(IntPtr descriptor in new IntPtr[]{access,directories,files})if(descriptor!=IntPtr.Zero)LocalFree(descriptor);
  }
 }
}
public static class NxFileOwners {
 [StructLayout(LayoutKind.Sequential)] struct UniqueProcess {public uint pid;public System.Runtime.InteropServices.ComTypes.FILETIME started;}
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct ProcessInfo {
  public UniqueProcess process;
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=256)] public string name;
  [MarshalAs(UnmanagedType.ByValTStr,SizeConst=64)] public string service;
  public uint type,status,session;
  [MarshalAs(UnmanagedType.Bool)] public bool restartable;
 }
 [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint handle,int flags,StringBuilder key);
 [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint handle,uint count,string[] files,uint apps,IntPtr processes,uint services,IntPtr names);
 [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle,out uint needed,ref uint count,[In,Out] ProcessInfo[] info,ref uint reasons);
 [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
 public static int Run(string file){
  uint handle;
  int error=RmStartSession(out handle,0,new StringBuilder(33));if(error!=0)throw new System.ComponentModel.Win32Exception(error);
  try{
   error=RmRegisterResources(handle,1,new string[]{file},0,IntPtr.Zero,0,IntPtr.Zero);
   if(error!=0)throw new System.ComponentModel.Win32Exception(error);
   uint needed=0,count=0,reasons=0;ProcessInfo[] rows=null;
   do{
    error=RmGetList(handle,out needed,ref count,rows,ref reasons);
    if(error==234&&needed>(rows==null?0:rows.Length)){count=needed;rows=new ProcessInfo[count];}
    else if(error!=0)throw new System.ComponentModel.Win32Exception(error);
   }while(error==234);
   var output=new List<string>();
   for(int i=0;i<count;i++){
    var start=rows[i].process.started;long ticks=((long)(uint)start.dwHighDateTime<<32)|(uint)start.dwLowDateTime;
    output.Add("{\\"pid\\":"+rows[i].process.pid+",\\"name\\":"+NxHookIdentity.Json(rows[i].name??"")+",\\"startedAt\\":"+NxHookIdentity.Json(ticks.ToString())+"}");
   }
   Console.Write("["+String.Join(",",output.ToArray())+"]");return 0;
  }finally{RmEndSession(handle);}
 }
}
`)+windowsJobHolderSource;
