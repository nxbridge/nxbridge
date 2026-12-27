import path from 'node:path';

const systemRoot = () => process.env.SystemRoot || process.env.windir || 'C:\\Windows';
export const windowsTool = (name: string) => path.win32.join(systemRoot(), 'System32', name);
export const windowsPowerShell = () => path.win32.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');


const fileBackoff=[20,40,80,160,320,640] as const;
export function windowsFileBackoff(error:unknown,platform=process.platform){
  if(platform==='win32'&&['EPERM','EBUSY','EACCES'].includes((error as NodeJS.ErrnoException)?.code??''))return fileBackoff;
}
