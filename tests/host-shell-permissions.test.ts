import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, relative, isAbsolute } from "node:path";
import { Agent } from "../packages/agent/src/agent.ts";
import { createExtensionRuntime, ExtensionRunner } from "../packages/coding-agent/src/core/extensions/index.ts";
import { SessionExecutionPolicy, type ExecutionPermissions } from "../packages/coding-agent/src/core/execution-policy.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { createBashTool } from "../packages/coding-agent/src/core/tools/bash.ts";
import { getShellConfig } from "../packages/coding-agent/src/utils/shell.ts";
import { createPowerShellTool } from "../packages/coding-agent/src/core/tools/powershell.ts";
import { getShellCwdBinding } from "../packages/coding-agent/src/core/tools/shell-cwd.ts";
import { shellAnalysisOwnership } from "../packages/coding-agent/src/core/shell-policy/shell-analysis.ts";
import { inspectBashPermissionScope } from "../packages/coding-agent/src/core/shell-policy/permission-bash.ts";
import { canonicalizeProspectivePath } from "../packages/coding-agent/src/core/files/protected-path-policy.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import { SessionTasks } from "../packages/coding-agent/src/core/tasks/session-tasks.ts";
import { CodemodeController } from "../packages/coding-agent/src/core/codemode.ts";
import { wrapToolDefinition } from "../packages/coding-agent/src/core/tools/tool-definition-wrapper.ts";
import { AssistantMessageEventStream } from "../packages/ai/src/utils/event-stream.ts";

const owned=createOwnedTaskFixture("native-shell-result-"), oldTemps=[process.env.TMP,process.env.TEMP,process.env.TMPDIR];
process.env.TMP=owned.root;process.env.TEMP=owned.root;process.env.TMPDIR=owned.root;
assert.equal(await fs.realpath(tmpdir()),await fs.realpath(owned.root));
test.after(() => { for (const [index,key] of ["TMP","TEMP","TMPDIR"].entries()) {
  if(oldTemps[index]===undefined) delete process.env[key];else process.env[key]=oldTemps[index];
} owned.cleanup(); });

async function fixture(t:test.TestContext, orchestration=false, mode: "host-restricted" | "host-write" = "host-write", shellPath?: string,
  config: ExecutionPermissions = {rules:[{tool:"*",decision:"allow"}]}) {
  const root=await fs.realpath(await fs.mkdtemp(join(owned.root,"case-"))), cwd=join(root,"project space"), outside=join(root,"outside"), added=join(root,"added");
  for(const directory of [cwd,outside,added]) await fs.mkdir(directory);
  const runtime=createExtensionRuntime(), manager=orchestration?SessionManager.create(cwd,join(root,"sessions")):SessionManager.inMemory(cwd), events=createEventBus();
  const tasks=orchestration?runtime.nativeTasks=new SessionTasks(runtime,events):undefined;
  runtime.appendEntry=(type,data) => {manager.appendCustomEntry(type,data);};
  const policy=runtime.nativePermissions=new SessionExecutionPolicy(runtime,"trusted-host",config,mode,[added],undefined,shellPath);
  const runner=new ExtensionRunner([],runtime,cwd,manager,{} as never);
  const agent=new Agent({streamFn:() => {throw new Error("offline fixture");},beforeToolCall:({toolCall,args,parentToolCallId}) =>
    runner.emitToolCall({type:"tool_call",toolName:toolCall.name,toolCallId:toolCall.id,parentToolCallId,input:args} as any)});
  agent.state.tools=[createBashTool(cwd,{shellPath}),createPowerShellTool(cwd)];
  const codemode=orchestration?new CodemodeController(()=>{}):undefined;
  if(tasks) agent.state.tools.push(wrapToolDefinition(tasks.definition,()=>runner.createContext()));
  if(codemode) {codemode.setTools(agent.state.tools);agent.state.tools.push(wrapToolDefinition(codemode.definition,()=>runner.createContext()));}
  runner.bindCore({getThinkingLevel:()=>"off",getActiveTools:()=>agent.state.tools.map(tool=>tool.name),getAllTools:()=>agent.state.tools,sendMessage:()=>{},appendEntry:(type:string,data:unknown)=>manager.appendCustomEntry(type,data)} as any,
    {getSignal:()=>agent.signal,getModel:()=>undefined,isProjectTrusted:()=>false,isIdle:()=>true,hasPendingMessages:()=>false} as any);
  const dialogs:string[]=[],notices:string[]=[];let choice:"allow"|"cancel"="allow",sequence=0;
  runner.setUIContext({...runner.getUIContext(),select:async (_title,choices,options) => {dialogs.push(options!.details!);return choice==="cancel"?undefined:choices[0];},
    notify:(message)=>{notices.push(message);}},"tui");
  if(orchestration) await runner.emit({type:"session_start",reason:"startup"} as any);
  t.after(async()=>{agent.abort();await agent.waitForIdle();await codemode?.close();runner.invalidate();await tasks?.dispose();policy.dispose();await runtime.executionBoundary.dispose();events.clear();});
  function event(name:string,input:object):any {return {type:"tool_call",toolName:name,toolCallId:"native-"+(++sequence),input};}
  return {root,cwd,outside,added,policy,dialogs,notices,tasks,ctx:()=>runner.createContext(),event,
    async resume(){assert.equal(runtime.executionBoundary.requiresUserInput,true);await runtime.executionBoundary.resumeForUser();},
    select(value:"allow"|"cancel"){choice=value;},
    async call(name:string,command:string,directory?:string){const input={command,...(directory===undefined?{}:{cwd:directory})},request=event(name,input);
      return agent.dispatchHostTool({type:"toolCall",id:request.toolCallId,name,arguments:input});},
    async callInput(name:string,input:object){
      const request=event(name,input);
      if(name!=="codemode") return agent.dispatchHostTool({type:"toolCall",id:request.toolCallId,name,arguments:input});
      let issued=false;
      agent.streamFunction=()=>{
        const stopReason=issued?"stop":"toolUse";
        const message:any={role:"assistant",api:"openai-responses",provider:"fixture",model:"fixture",timestamp:0,stopReason,
          usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
          content:issued?[{type:"text",text:"done"}]:[{type:"toolCall",id:request.toolCallId,name,arguments:input}]};
        issued=true;const stream=new AssistantMessageEventStream();stream.push({type:"done",reason:stopReason,message});return stream;
      };
      await agent.prompt("run offline fixture");
      const result=agent.state.messages.find(message=>message.role==="toolResult"&&message.toolCallId===request.toolCallId);
      assert.ok(result&&result.role==="toolResult");return result;
    },
    async authorize(name:string,command:string){const input={command},request=event(name,input);
      try {const grant=await policy.authorize(request,runner.createContext());grant.release();}
      finally {getShellCwdBinding(input)?.release();}}
  };
}
function quote(tool:string,value:string):string {return tool==="bash"?"'"+value.replaceAll("\\","/").replaceAll("'","'\\''")+"'":"'"+value.replaceAll("'","''")+"'";}
function text(result:any):string {return result.content.filter((block:any)=>block.type==="text").map((block:any)=>block.text).join("\n");}

test("native shell approval precedes actual deletion, cancellation retries, and added cwd stays workspace-bound",async t=>{
  const f=await fixture(t,false,"host-restricted");
  const shells=process.platform==="win32"?["bash","powershell"]:["bash"];
  for(const shell of shells) {
    const target=join(f.outside,shell+".txt"), rel=relative(f.root,target);assert.ok(!isAbsolute(rel)&&!rel.startsWith(".."));
    await fs.writeFile(target,"owned");
    const command=shell==="bash"?"rm -f -- "+quote(shell,target):"Remove-Item -LiteralPath "+quote(shell,target);
    f.select("cancel");let before=f.dialogs.length;
    const cancelled=await f.call(shell,command);assert.equal(cancelled.isError,true);assert.match(text(cancelled),/APPROVAL_CANCELLED/);
    assert.equal(await fs.readFile(target,"utf8"),"owned");assert.equal(f.dialogs.length,before+1);
    f.select("allow");const approved=await f.call(shell,command);assert.equal(approved.isError,false,text(approved));
    await assert.rejects(fs.stat(target),{code:"ENOENT"});assert.equal(f.dialogs.length,before+2);
    assert.match(f.dialogs.at(-1)!,/工作区外/);
  }
  await fs.writeFile(join(f.added,"owned.txt"),"owned");const before=f.dialogs.length;
  const added=await f.call("bash","rm -f owned.txt",f.added);assert.equal(added.isError,false,text(added));
  assert.equal(f.dialogs.length,before);await assert.rejects(fs.stat(join(f.added,"owned.txt")),{code:"ENOENT"});
  const temps=await f.call("bash",`node -e 'process.stdout.write(require("node:os").tmpdir())'`);
  assert.equal(temps.isError,false,text(temps));assert.ok(text(temps).includes(owned.root));
});

test("existing mutation evidence distinguishes external writes from reads and refuses sensitive deletion",async t=>{
  const f=await fixture(t,false,"host-restricted"), file=join(f.outside,"existing.txt");await fs.writeFile(file,"original");
  await assert.rejects(f.authorize("bash","printf changed > "+quote("bash",file)),/EXTERNAL_FILE_WRITE_BLOCKED/);
  assert.equal(await fs.readFile(file,"utf8"),"original");assert.equal(f.dialogs.length,0);assert.equal(f.notices.length,1);
  await f.resume();
  await fs.writeFile(join(f.cwd,"local.txt"),"owned");
  const mixed=await f.call("bash","cat "+quote("bash",file)+"; rm -f local.txt");
  assert.equal(mixed.isError,false,text(mixed));assert.equal(f.dialogs.length,0);
  for(const command of ["rm -rf .","rm -rf .git"]) await assert.rejects(f.authorize("bash",command),/敏感目标禁止删除/);
  if(process.platform==="win32") await assert.rejects(f.authorize("powershell","Remove-Item -Recurse -LiteralPath "+quote("powershell",parse(f.cwd).root)),/敏感目标禁止删除/);
  assert.equal(f.dialogs.length,0);
  await fs.mkdir(join(f.cwd,".git"));await f.authorize("bash","git add local.txt");assert.equal(f.dialogs.length,0);
});

test("PowerShell backslash paths keep their separators before native authorization",{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t,false,"host-restricted");
  // Unquoted Windows paths are the common PowerShell spelling; a backslash is not a Bash escape there.
  await f.authorize("powershell","Remove-Item -Recurse -Force ..\\outside\\x");
  assert.equal(f.dialogs.length,1);assert.match(f.dialogs[0]!,/工作区外/);assert.ok(f.dialogs[0]!.includes(join(f.outside,"x")));
  await assert.rejects(f.authorize("powershell","Remove-Item -Recurse -Force .\\.git"),/敏感目标禁止删除/);
  await f.authorize("powershell","Remove-Item -Recurse -Force .\\dist");
  assert.equal(f.dialogs.length,1);
  // A quoted nested Bash script keeps its own backslash meaning: `.\./outside/x` is `../outside/x` there.
  await f.authorize("powershell","bash -c 'rm -rf .\\./outside/x'");
  assert.equal(f.dialogs.length,2);assert.ok(f.dialogs[1]!.includes(join(f.outside,"x")));
});

test("native authorization reads PowerShell file cmdlets and cmd /c operands like rm and redirection",{skip:process.platform!=="win32"},async t=>{
  const f=await fixture(t,false,"host-restricted");await fs.writeFile(join(f.outside,"existing.txt"),"original");await fs.writeFile(join(f.outside,"a,b.txt"),"original");
  // After Claude Code's PowerShell scope checks: cmdlet writers and cmd deletions use the existing outside-path rules.
  // Named parameters bind before positionals, a quoted comma stays in one path, a list continues across
  // words, a copy into a directory writes the source name there, and New-Item -Name joins its Path.
  for(const command of ["Set-Content ..\\outside\\existing.txt changed","Copy-Item a.txt -Destination ..\\outside\\existing.txt",
    "Copy-Item ..\\outside\\existing.txt -Path a.txt","Set-Content -Path \"../outside/a,b.txt\" changed",
    "Set-Content -Path a.txt, ../outside/existing.txt -Value changed","Copy-Item -Path existing.txt -Destination ../outside",
    "Copy-Item -Path a.txt -Dest ../outside/existing.txt","Set-Content -Path ../outside/existing.txt '-WhatIf'",
    "Set-Content -Path:\"../outside/existing.txt\" -Value changed",
    "New-Item -Path ../outside -Name existing.txt -ItemType File -Force"]) {
    await assert.rejects(f.authorize("powershell",command),/EXTERNAL_FILE_WRITE_BLOCKED/,command);await f.resume();
  }
  // Aliases follow the interpreter: a PowerShell script started from Bash still reads `ri`.
  const nested=f.dialogs.length;await f.authorize("bash","pwsh -Command 'ri ../outside/existing.txt'");
  assert.equal(f.dialogs.length,nested+1);assert.ok(f.dialogs.at(-1)!.includes(f.outside));
  // cmd runs `"del /q" path` as one joined command; that form is not re-split, so it asks.
  const fragment=f.dialogs.length;await f.authorize("powershell","cmd /c \"del /q\" ../outside/existing.txt");
  assert.equal(f.dialogs.length,fragment+1);
  for(const command of ["Move-Item ..\\outside\\existing.txt b.txt","ri ..\\outside\\x -r -fo","cmd /c rd /s /q ..\\outside\\x","cmd /c \"del /q ..\\outside\\existing.txt\""]) {
    const before=f.dialogs.length;await f.authorize("powershell",command);
    assert.equal(f.dialogs.length,before+1,command);assert.ok(f.dialogs.at(-1)!.includes(f.outside),command);
  }
  const before=f.dialogs.length;
  await f.authorize("powershell","Set-Content .\\a.txt hi; Copy-Item a.txt b.txt; 'hi' | Tee-Object -Variable v; Rename-Item -Path a.txt -NewName c.txt; cmd /c move /y b.txt d.txt");
  // -WhatIf previews without running the cmdlet.
  await f.authorize("powershell","Set-Content -Path ../outside/existing.txt -Value changed -WhatIf");
  assert.equal(f.dialogs.length,before);
  await assert.rejects(f.authorize("powershell","cmd /c \"rd /s /q .\\.git\""),/敏感目标禁止删除/);
  // The legacy guard's scan is unchanged; only native authorization reads cmdlet operands.
  assert.equal(inspectBashPermissionScope({command:"Set-Content ../outside/a.txt hi"},f.cwd)?.mutationDetected,false);
});

test("a prospective path beneath an existing regular file resolves instead of failing authorization",async t=>{
  // Copy-Item a.txt b.txt also reports b.txt/a.txt for a directory destination; on Linux that is ENOTDIR.
  const f=await fixture(t), file=join(f.cwd,"b.txt");await fs.writeFile(file,"x");
  assert.equal(await canonicalizeProspectivePath(join(file,"a.txt")),join(await fs.realpath(file),"a.txt"));
});

const buildLog = 'dotnet build Demo.csproj --no-restore -v:q; if($LASTEXITCODE){exit $LASTEXITCODE}; '
  + "$env:PROOF=Join-Path $PWD 'Reports/Local/view04'; & 'D:\\Tools\\runner.exe' --verbose --path . "
  + '*> "$env:PROOF.log"; $rc=$LASTEXITCODE; Select-String -Path "$env:PROOF.log" -Pattern "WARNING:|ERROR:" '
  + '| ForEach-Object {$_.Line} | Select-Object -First 26; exit $rc';

const sourceScript = `cat > feature.cs <<'EOF'
class Example { int Value() => 1; }
EOF
${process.platform === "win32" ? "python" : "python3"} -X utf8 - <<'PY'
from pathlib import Path
p=Path('other.cs')
p.write_text(p.read_text().replace('old', 'new'))
PY`;

test("full host accepts compound source scripts without an extra approval in direct and CodeMode calls", async t=>{
  const f=await fixture(t,true,"host-write",undefined,{});
  f.select("cancel");
  for(const direct of [true,false]){
    await fs.writeFile(join(f.cwd,"other.cs"),"old");
    const result=direct ? await f.call("bash",sourceScript) :
      await f.callInput("codemode",{code:`text(await tools.bash({command:${JSON.stringify(sourceScript)}}))`});
    assert.equal(result.isError,false,text(result));
    assert.equal(f.dialogs.length,0);
    assert.equal(await fs.readFile(join(f.cwd,"other.cs"),"utf8"),"new");
    assert.match(await fs.readFile(join(f.cwd,"feature.cs"),"utf8"),/class Example/);
  }
  const restricted=await fixture(t,false,"host-restricted",undefined,{});
  await restricted.authorize("bash",sourceScript);
  assert.equal(restricted.dialogs.length,1);
  const ruled=await fixture(t,false,"host-write",undefined,{rules:[{tool:"bash",path:"feature.cs",decision:"deny"}]});
  await assert.rejects(ruled.authorize("bash",sourceScript),/Explicitly denied/);
});

test("full host variable log redirection does not prompt across builds or shell tools",async t=>{
  const f=await fixture(t,false,"host-write",undefined,{});
  f.select("cancel");
  for (const command of [buildLog.replace("view04","view02"),buildLog,'Write-Output done >> $log'])
    await f.authorize("powershell",command);
  await f.authorize("bash",'npm run build > "$LOG" 2>&1');
  assert.equal(f.dialogs.length,0);
});

test("full host skips effect analysis for every command shape, including uncertain and destructive operations",async t=>{
  const f=await fixture(t,false,"host-write",undefined,{approval:"never"});
  const before=shellAnalysisOwnership.created;
  for(const command of [
    "mkdir -p Reports/Model; cd Reports/Model; cat > index.html <<'EOF'\n<script>render()</script>\nEOF",
    "cd Reports/Model; rm -rf .testedge check.png small.jpg; cat > README.md <<'EOF'\n# Demo\nEOF\nls -a; git status --short --",
    "rm -rf .git", 'rm "$file"; echo x > "$LOG"', "rm -f /tmp/log; rm -rf ../outside", sourceScript,
    "echo ok; ".repeat(70)+"rm ../outside/result",
  ]) await f.authorize("bash",command);
  for(const command of [buildLog, 'Remove-Item $path; '+buildLog, 'Move-Item $source $target', 'echo x > $(Get-Location)'])
    await f.authorize("powershell",command);
  assert.equal(shellAnalysisOwnership.created,before);
  assert.equal(f.dialogs.length,0);
});

test("full host direct and CodeMode run directory changes, cleanup and heredocs in a temporary project",async t=>{
  const f=await fixture(t,true,"host-write",undefined,{});
  f.select("cancel");
  const setup="mkdir -p Reports/Model; cd Reports/Model; cat > index.html <<'EOF'\n<section>example</section>\nEOF";
  const cleanup="cd Reports/Model; rm -f check.png small.jpg; cat > README.md <<'EOF'\n# Demo\nEOF\nls -a";
  const dir=join(f.cwd,"Reports","Model");
  for (const direct of [true,false]) {
    for (const command of [setup,cleanup]) {
      const result=direct ? await f.call("bash",command) :
        await f.callInput("codemode",{code:`text(await tools.bash({command:${JSON.stringify(command)}}))`});
      assert.equal(result.isError,false,text(result));
      if (command===setup) {
        assert.equal(await fs.readFile(join(dir,"index.html"),"utf8"),"<section>example</section>\n");
        await fs.writeFile(join(dir,"check.png"),"fixture");
      }
    }
    await assert.rejects(fs.stat(join(dir,"check.png")),{code:"ENOENT"});
    assert.equal(await fs.readFile(join(dir,"README.md"),"utf8"),"# Demo\n");
  }
  assert.equal(f.dialogs.length,0);
});

test("incomplete shell scans retain confirmation for restricted writes",async t=>{
  const f=await fixture(t,false,"host-restricted");
  const output='echo ok > "$LOG"';
  const commands=[
    output+'; '+ 'echo ok; '.repeat(70),
    'echo ok > audit.log; '+'echo ok; '.repeat(70),
    output+'; '+ '$('.repeat(6)+'echo ok'+')'.repeat(6),
    '$('.repeat(6)+'echo ok'+')'.repeat(6)+'; '+output,
  ];
  for(const tool of ["bash","powershell"]) {
    for(const command of commands) {
      const before=f.dialogs.length;
      await f.authorize(tool,command);
      assert.equal(f.dialogs.length,before+1,tool+" incomplete scan");
      await f.authorize(tool,"echo ok > local.log");
      assert.equal(f.dialogs.length,before+1,tool+" fresh request");
    }
  }
});

test("restricted mode confirms uncertain executable methods",async t=>{
  const f=await fixture(t,false,"host-restricted");
  const dynamic='node -e \'const suffix="Text"; writer[`write${suffix}`](target)\'';
  for(const command of [dynamic, dynamic+' > "$LOG"', 'echo ok > "$LOG"; '+dynamic]) {
    const before=f.dialogs.length;
    await f.authorize("bash",command);
    assert.equal(f.dialogs.length,before+1,command);
    await f.authorize("bash","echo ok > local.log");
    assert.equal(f.dialogs.length,before+1);
  }
});

test("restricted mode preserves recognized deletion without a literal target across authorizations",async t=>{
  const f=await fixture(t,false,"host-restricted");
  for(const command of [
    'node -e \'require("fs").unlinkSync(target)\'',
    'node -e \'fs.rmSync(folder, {recursive:true})\' > "$LOG"',
    "python -c 'shutil.rmtree(directory)'",
    "python -c 'path.unlink()'",
    "printf '%s' name | xargs rm",
    "find -name '*.tmp' -delete",
  ]) {
    const before=f.dialogs.length;
    await f.authorize("bash",command);
    assert.equal(f.dialogs.length,before+1,command);
    await f.authorize("bash","echo ok > local.log");
    assert.equal(f.dialogs.length,before+1,"fresh write after "+command);
  }
  const before=f.dialogs.length;
  await f.authorize("powershell","Get-ChildItem *.tmp | Remove-Item");
  assert.equal(f.dialogs.length,before+1);
  await f.authorize("powershell","echo ok > local.log");
  assert.equal(f.dialogs.length,before+1);
});

test("variable log redirection keeps restricted, explicit and mixed-operation decisions",async t=>{
  const restricted=await fixture(t,false,"host-restricted");
  await restricted.authorize("powershell",buildLog);
  assert.equal(restricted.dialogs.length,1);
  assert.equal(restricted.dialogs[0]!.match(/^cwd: /gm)?.length,1);
  assert.ok(restricted.dialogs[0]!.includes(buildLog));
  const ruled=await fixture(t,false,"host-write",undefined,{rules:[
    {tool:"powershell",command:buildLog,decision:"ask"},
    {tool:"bash",command:'echo x > "$LOG"',decision:"deny"},
    {tool:"bash",path:"private",decision:"deny"},
  ]});
  await ruled.authorize("powershell",buildLog);
  await assert.rejects(ruled.authorize("bash",'echo x > "$LOG"'),/Explicitly denied/);
  await ruled.authorize("bash",'echo y > "$LOG"');
  assert.equal(ruled.dialogs.length,2);
  assert.match(ruled.dialogs[1]!,/路径规则/);
  await ruled.authorize("bash","rm -f ../outside/file.txt");
  await assert.rejects(ruled.authorize("bash","rm -f private/file.txt"),/Explicitly denied/);
  assert.equal(ruled.dialogs.length,2);
  const f=await fixture(t,false,"host-restricted");
  for (const command of ['Remove-Item $path; '+buildLog,buildLog+'; Move-Item $source $target']) {
    const before=f.dialogs.length;
    await f.authorize("powershell",command);
    assert.equal(f.dialogs.length,before+1,command);
  }
  await f.authorize("bash",'rm "$file"; echo x > "$LOG"');
  assert.equal(f.dialogs.length,3);
  await assert.rejects(f.authorize("bash",'rm -rf .git; echo x > "$LOG"'),/敏感目标禁止删除/);
  await f.authorize("powershell",buildLog);
  assert.equal(f.dialogs.length,4);
});

test("direct and CodeMode variable log redirection write real output without approval",async t=>{
  const f=await fixture(t,true);
  f.select("cancel");
  const tool=process.platform==="win32"?"powershell":"bash";
  const command=tool==="powershell"
    ? '$env:PROOF=Join-Path $PWD "sample"; Write-Output proof *> "$env:PROOF.log"'
    : 'LOG=sample.log; printf "proof" > "$LOG"';
  const direct=await f.call(tool,command);
  assert.equal(direct.isError,false,text(direct));
  const log=join(f.cwd,"sample.log");
  assert.match((await fs.readFile(log)).toString().replaceAll("\0",""),/proof/);
  const code="text(await tools."+tool+"("+JSON.stringify({command:command.replace("sample","second")})+"))";
  const result=await f.callInput("codemode",{code});
  assert.equal(result.isError,false,text(result));
  assert.match((await fs.readFile(join(f.cwd,"second.log"))).toString().replaceAll("\0",""),/proof/);
  assert.equal(f.dialogs.length,0);
});

test("only recognized uncertain mutations ask; ordinary shell paths, recovery and npm keep actual runtime semantics",async t=>{
  const f=await fixture(t,false,"host-restricted");
  await f.authorize("bash",'rm -rf "$X"');assert.equal(f.dialogs.length,1);assert.match(f.dialogs[0]!,/不能确认全部目标/);
  if(process.platform==="win32") {
    await f.authorize("bash","rm -rf /unmapped/example");assert.equal(f.dialogs.length,2);
    assert.match(f.dialogs.at(-1)!,/不能确认全部目标/);assert.ok(!f.dialogs.at(-1)!.includes("D:\\tmp"));
  }
  const before=f.dialogs.length;
  for(const command of ["cd /tmp && printf 'DIRECTORY_OK'","cd missing-directory || printf 'RECOVERED'"]) {
    const result=await f.call("bash",command);assert.equal(result.isError,false,text(result));
  }
  const child=join(f.cwd,"sub");await fs.mkdir(child);
  await fs.writeFile(join(f.cwd,"package.json"),JSON.stringify({private:true,scripts:{verify:"node -e \"process.stdout.write('PARENT_OK')\""}}));
  const npm=await f.call("bash","npm run verify --silent",child);assert.equal(npm.isError,false,text(npm));assert.match(text(npm),/PARENT_OK/);
  assert.equal(f.dialogs.length,before);
});

test("full host Bash creates, overwrites and deletes actual Git Bash /tmp files without a prompt", {skip:process.platform!=="win32"}, async t=>{
  const f=await fixture(t);
  const name="approval file 中文.txt", file=join(f.outside,name);
  const operand=quote("bash","/tmp/"+relative(owned.root,file).replaceAll("\\","/"));
  // Other active MSYS processes can supply a shared /tmp mount. Only perform effects
  // beneath this fixture's unique existing parent, and always exercise authorization.
  await f.authorize("bash","printf first > "+operand);
  await f.authorize("bash","rm -f -- "+operand);
  const mount=await f.call("bash","/usr/bin/cygpath -aw /tmp");
  if (text(mount).trim() === owned.root) {
    for (const value of ["first", "second"]) {
      const write=await f.call("bash","printf "+value+" > "+operand);
      assert.equal((write.details as any)?.shellExecution?.exitCode,0,text(write));
      assert.equal(await fs.readFile(file,"utf8"),value);
    }
    const removed=await f.call("bash","rm -f -- "+operand);
    assert.equal((removed.details as any)?.shellExecution?.exitCode,0,text(removed));
    await assert.rejects(fs.stat(file),{code:"ENOENT"});
    const alias=join(f.outside,"protected-root");
    const ruled=await fixture(t,false,"host-write",undefined,{rules:[{tool:"bash",decision:"deny",path:"."}]});
    await fs.symlink(ruled.cwd,alias,"junction");
    try {
      const source="/tmp/"+relative(owned.root,alias).replaceAll("\\","/");
      await assert.rejects(ruled.authorize("bash","rm -rf -- "+quote("bash",source)),/Explicitly denied/);
    } finally { await fs.unlink(alias); }
    t.diagnostic("Real Git Bash create, overwrite and unlink verified");
  } else t.diagnostic("Shared /tmp is outside this fixture; exercised authorization only");
  await f.authorize("bash","rm -rf /tmp/literal-dir");
  assert.equal(f.dialogs.length,0);
  for(const command of ["rm -rf /tmp", "rm -rf /tmp/../other", "rm -f /tmp/a "+quote("bash",join(f.outside,"other")),
    'rm -rf /tmp/"$dynamic"', 'pwsh -Command "Remove-Item /tmp/unmapped"', "node -e 'require(\"fs\").unlinkSync(\"/tmp/unmapped\")'"]) {
    await f.authorize("bash",command);assert.equal(f.dialogs.length,0,command);
  }
  const restricted=await fixture(t,false,"host-restricted");
  await restricted.authorize("bash","rm -f /tmp/existing");assert.equal(restricted.dialogs.length,1);
});

test("configured Git Bash resolves temp operands when default discovery cannot find Bash", {skip:process.platform!=="win32"}, async t=>{
  const configured=getShellConfig().shell;
  const f=await fixture(t,false,"host-write",configured,{rules:[{tool:"bash",path:"private",decision:"deny"}]});
  const keys=["PATH","ProgramFiles","ProgramFiles(x86)"];
  const previous=keys.map(key=>process.env[key]);
  try {
    for(const key of keys) process.env[key]=f.outside;
    assert.throws(()=>getShellConfig(),/No bash shell found/);
    await f.authorize("bash","rm -f /tmp/configured-test.txt");
    assert.equal(f.dialogs.length,0);
  } finally {
    for(const [i,key] of keys.entries()) {
      if(previous[i]===undefined) delete process.env[key]; else process.env[key]=previous[i];
    }
  }
});

test("CodeMode children and managed background commands share the same native approval before effects",async t=>{
  const f=await fixture(t,true,"host-restricted");
  for(const mode of ["codemode","background"]) {
    const file=join(f.outside,mode+".txt");await fs.writeFile(file,"owned");
    const input={command:"rm -f -- "+quote("bash",file),...(mode==="background"?{cwd:f.cwd,background:true}:{})};
    const args=mode==="codemode"?{code:"await tools.bash("+JSON.stringify(input)+");"}:input;
    const name=mode==="codemode"?"codemode":"bash", before=f.dialogs.length;
    f.select("cancel");const cancelled=await f.callInput(name,args);assert.equal(cancelled.isError,true,text(cancelled));
    assert.equal(await fs.readFile(file,"utf8"),"owned");assert.equal(f.dialogs.length,before+1,text(cancelled));
    assert.equal(f.tasks!.shell.scheduler.outstanding,0);
    f.select("allow");const approved=await f.callInput(name,args);assert.equal(approved.isError,false,text(approved));
    if(mode==="background") {
      const id=(approved.details as any).backgroundTask.id;
      const completed=await f.callInput("tasks",{action:"wait",id,timeoutMs:5000});
      assert.match(text(completed),/completed/);assert.equal((completed.details as any).result.shellExecution.exitCode,0);
    }
    await assert.rejects(fs.stat(file),{code:"ENOENT"});assert.equal(f.dialogs.length,before+2);
  }
});

test("native evidence preserves independent writes and does not treat search scope as overwrite",async t=>{
  const f=await fixture(t,false,"host-restricted"), file=join(f.outside,"evidence.txt");await fs.writeFile(file,"original");
  const target=quote("bash",file);
  await t.test("write then delete keeps the write decision",async()=>{
    await assert.rejects(f.authorize("bash","printf changed > "+target+"; rm "+target),/EXTERNAL_FILE_WRITE_BLOCKED/);
    await f.resume();
  });
  await t.test("existing find scope asks without an invented overwrite",async()=>{
    const before=f.dialogs.length;await f.authorize("bash","find "+target+" -delete");
    assert.equal(f.dialogs.length,before+1);assert.match(f.dialogs.at(-1)!,/会删除目录中的文件/);
  });
  const before=f.dialogs.length;
  await f.authorize("bash","mv "+target+" "+quote("bash",join(f.cwd,"moved.txt")));
  assert.equal(f.dialogs.length,before+1,"a move source is deletion evidence, not an invented overwrite");
  assert.equal(await fs.readFile(file,"utf8"),"original");
});

test("deleting files inside a workspace directory runs like other workspace deletes; the root, .git and outside ask",async t=>{
  const f=await fixture(t,false,"host-restricted");await fs.mkdir(join(f.cwd,"dist"));await fs.mkdir(join(f.cwd,".git"));
  for(const command of ["rsync -a --delete src/ dist/","find dist -name '*.map' -delete","find dist -name '-L' -delete"]) {
    const before=f.dialogs.length;await f.authorize("bash",command);assert.equal(f.dialogs.length,before,command);
  }
  for(const command of ["rsync -a --delete ../build/ .","find .git -name '*.lock' -delete","rsync -a --delete src/ "+quote("bash",f.outside),
    "find dist "+quote("bash",f.outside)+" -type f -delete","find '' "+quote("bash",f.outside)+" -type f -delete"]) {
    const before=f.dialogs.length;await f.authorize("bash",command);
    assert.equal(f.dialogs.length,before+1,command);assert.match(f.dialogs.at(-1)!,/会删除目录中的文件/,command);
  }
  // Following links leaves the search roots, so the scope is uncertain and asks.
  for(const command of ["find -L dist -type f -delete","find dist -follow -type f -delete"]) {
    const before=f.dialogs.length;await f.authorize("bash",command);assert.equal(f.dialogs.length,before+1,command);
  }
});
