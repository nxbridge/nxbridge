import {readFileSync} from 'node:fs';


export function parseCompleteJsonl<T=any>(text:string):T[]{
  const end=text.lastIndexOf('\n');
  return end<0?[]:text.slice(0,end).split('\n').map(line=>JSON.parse(line) as T);
}

export function readCompleteJsonl<T=any>(filename:string):T[]{
  let text:string;
  try{text=readFileSync(filename,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
  return parseCompleteJsonl<T>(text);
}
