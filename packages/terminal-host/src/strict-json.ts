/** Private IPC is still an untrusted message boundary. JSON.parse alone
 * silently replaces duplicate (including escaped) keys before validation. */
export function parseIpcJson(text:string):unknown {
 const value:unknown=JSON.parse(text);
 const stack:{object:boolean;key:boolean;keys:Set<string>}[]=[];
 for(const token of text.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]/g)??[]){
  if(token==='{'||token==='['){if(stack.length>=64)throw Error('ipc_json_depth');stack.push({object:token==='{',key:true,keys:new Set()});}
  else if(token==='}'||token===']')stack.pop();
  else {const top=stack.at(-1);if(!top?.object)continue;if(token===',')top.key=true;else if(token.startsWith('"')&&top.key){const key=JSON.parse(token) as string;if(top.keys.has(key))throw Error('ipc_duplicate_key');top.keys.add(key);top.key=false;}}
 }
 return value;
}
