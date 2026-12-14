// Exercise an installed, standalone bundle without repository dependencies or credentials.
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const sourcePlugin = resolve(process.argv[2] ?? 'plugins/loom-memory');
const home = await mkdtemp(join(tmpdir(), 'loom-installed-smoke-'));
const plugin = join(home, 'installed plugin with spaces');
let child;
try {
  await cp(sourcePlugin, plugin, {recursive:true});
  await writeFile(join(home, 'config.json'), JSON.stringify({token:'synthetic-smoke-token',url:'http://127.0.0.1:1',capture:false,recall:false}), {mode:0o600});
  // Exercise the actual native Codex manifest. Codex resolves relative cwd
  // against the installed plugin, but does not expand Claude variables in args.
  const manifest = JSON.parse(await readFile(join(plugin,'.codex-plugin/plugin.json'),'utf8'));
  const config = manifest.mcpServers['loom-memory'];
  child = spawn(config.command === 'node' ? process.execPath : config.command, config.args, {
    cwd:config.cwd ? resolve(plugin,config.cwd) : home, env:{PATH:process.env.PATH,LOOM_MEMORY_HOME:home}, stdio:['pipe','pipe','pipe'],
  });
  const pending = new Map();
  const lines = createInterface({input:child.stdout});
  lines.on('line',line=>{
    try {const message=JSON.parse(line);const p=pending.get(message.id);if(p){pending.delete(message.id);p.resolve(message);}} catch {}
  });
  const call = async (id,method,params) => {
    const promise = new Promise((resolve,reject)=>pending.set(id,{resolve,reject}));
    const timer=setTimeout(()=>pending.get(id)?.reject(new Error(`Timed out: ${method}`)),10000);
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    try {const response=await promise;assert(!response.error,JSON.stringify(response.error));return response.result;}
    finally {clearTimeout(timer);pending.delete(id);}
  };
  const init=await call(1,'initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'distribution-smoke',version:'1'}});
  // The shipped bundle must report the version in the manifest; a stale dist/ fails here.
  const {version}=JSON.parse(await readFile(join(plugin,'.claude-plugin/plugin.json'),'utf8'));
  assert.deepEqual(init.serverInfo,{name:'loom-memory',version},'dist/cli.js reports a different version than .claude-plugin/plugin.json');
  child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const tools=await call(2,'tools/list',{});
  assert.deepEqual(tools.tools.map(x=>x.name).sort(),['complete_connection','create_graph','inquiry_close','inquiry_list','inquiry_open','list_graph_organizations','list_graphs','memory_read','memory_search','memory_status','prepare_bug_report','read_session','remember','report_memory_use','submit_bug_report','switch_graph']);
  const result=await call(3,'tools/call',{name:'memory_status',arguments:{}});
  assert(!result.isError, JSON.stringify(result));assert.equal(JSON.parse(result.content[0].text).queue.events,0);
  assert(!JSON.stringify(result).includes('synthetic-smoke-token'));
  console.log('Installed bundle: MCP initialize with the manifest version, sixteen tools, and memory_status passed without node_modules or external services.');
} finally {
  if(child && child.exitCode===null){
    const exited=new Promise(done=>child.once('exit',done));child.kill('SIGTERM');
    const timer=setTimeout(()=>child.kill('SIGKILL'),2000);await exited;clearTimeout(timer);
  }
  await rm(home,{recursive:true,force:true});
}
