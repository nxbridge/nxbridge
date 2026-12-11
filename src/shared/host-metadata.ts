
export const HOSTS=['claude','codex','agy'] as const;
export type Host=(typeof HOSTS)[number];

export type PluginHost=Exclude<Host,'agy'>;
const nativeHostProcess=new RegExp(`^(?:${HOSTS.join('|')})(?:\\.exe)?(?:\\.old\\.\\d+)?$`,'i');
export const isNativeHostProcess=(name:string):boolean=>nativeHostProcess.test(name);


export const legacyManagedPeerName=(host:Host)=>`nxbridge · ${host} 搭档`;

export function memberDisplayName({host,name,owner}:{host:Host;name?:string|null;owner?:string|null}):string{
  return !name||owner==='nxbridge'&&name===legacyManagedPeerName(host)?HOST_METADATA[host].label:name;
}


export const CLAUDE_RULE_CARRIER_MIN_VERSION='2.1.332';

type HostMetadata={
  [H in Host]:{
    label:string;
    binaryKey:`${H}Binary`;
    homeKey:`${H}Home`;
    commandKey:`${H}Command`;
    homeVariable:string|null;
    homeDirectory:string;
    backgroundOnly:boolean;
  };
};


export const HOST_METADATA={
  claude:{
    label:'Claude',
    binaryKey:'claudeBinary',homeKey:'claudeHome',commandKey:'claudeCommand',
    homeVariable:'CLAUDE_CONFIG_DIR',homeDirectory:'.claude',
    backgroundOnly:false,
  },
  codex:{
    label:'Codex',
    binaryKey:'codexBinary',homeKey:'codexHome',commandKey:'codexCommand',
    homeVariable:'CODEX_HOME',homeDirectory:'.codex',
    backgroundOnly:false,
  },
  agy:{
    label:'Gemini',
    binaryKey:'agyBinary',homeKey:'agyHome',commandKey:'agyCommand',
    homeVariable:null,homeDirectory:'.gemini/antigravity-cli',
    backgroundOnly:true,
  },
} as const satisfies HostMetadata;
