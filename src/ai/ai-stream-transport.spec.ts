import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

it.each(['completed', 'truncated', 'incomplete', 'failed'])(
  'requires verified provider completion through the installed Responses adapter (%s)',
  (mode) => {
    const script = `
    const assert=require('node:assert/strict');
    const final={id:'resp_test',object:'response',created_at:1,status:'completed',model:'gpt-4.1-mini',
      output:[{type:'message',id:'msg_test',role:'assistant',status:'completed',content:[{type:'output_text',text:'Xin chào',annotations:[]}]}],
      usage:{input_tokens:10,output_tokens:5,total_tokens:15,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}};
    global.fetch=async(url,init)=>{
      const body=JSON.parse(init.body);
      assert.equal(body.stream,true); assert.equal(body.max_output_tokens,2000);
      const frames=[
        {type:'response.created',response:{...final,status:'in_progress',output:[]}},
        {type:'response.output_item.added',output_index:0,item:{type:'message',id:'msg_test',role:'assistant',content:[]}},
        {type:'response.output_text.delta',item_id:'msg_test',output_index:0,content_index:0,delta:'Xin '},
        {type:'response.output_text.delta',item_id:'msg_test',output_index:0,content_index:0,delta:'chào'},
        ...(${JSON.stringify(mode)}==='truncated' ? [] : [{type:'response.'+(${JSON.stringify(mode)}==='completed'?'completed':${JSON.stringify(mode)}),response:{...final,status:${JSON.stringify(mode)}}}]),
      ];
      return new Response(frames.map(e=>'event: '+e.type+'\\ndata: '+JSON.stringify(e)+'\\n\\n').join(''),{headers:{'content-type':'text/event-stream'}});
    };
    const {AiAgentService}=require('./src/ai/ai-agent.service.ts');
    (async()=>{
      const service=new AiAgentService({}, {get:key=>key==='ai.apiKey'?'fake-key':'gpt-4.1-mini'});
      const events=[];
      const pending=service.run([{role:'user',content:'Chào'}],undefined,e=>events.push(e));
      if(${JSON.stringify(mode)}!=='completed') {
        await assert.rejects(pending);
        assert(events.some(e=>e.type==='activity' && e.name==='model' && e.status==='failed'));
        return;
      }
      const result=await pending;
      assert.equal(result.content,'Xin chào');
      assert.deepEqual(events.filter(e=>e.type==='text').map(e=>e.text),['Xin ','chào']);
      assert.equal(result.usage.inputTokens,10);
    })().catch(e=>{console.error(e);process.exitCode=1});
  `;
    const result = spawnSync(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', script],
      {
        cwd: resolve(__dirname, '../..'),
        encoding: 'utf8',
        timeout: 20000,
        env: {
          ...process.env,
          TS_NODE_COMPILER_OPTIONS: JSON.stringify({
            module: 'CommonJS',
            moduleResolution: 'Node',
            resolvePackageJsonExports: false,
          }),
        },
      },
    );
    expect({ exitCode: result.status, error: result.stderr }).toEqual({
      exitCode: 0,
      error: '',
    });
  },
  25000,
);
