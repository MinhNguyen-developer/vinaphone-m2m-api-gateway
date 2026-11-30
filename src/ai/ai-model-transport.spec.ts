import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

// Exercise the installed LangChain adapter, not a mocked createModel method.
// A child process isolates the fake fetch from Jest and never contacts OpenAI.
describe('OpenAI request compatibility', () => {
  it.each(['gpt-4.1-mini', 'gpt-6-luna'])(
    'uses the Responses token budget for %s',
    (model) => {
      const script = `
      const assert = require('node:assert/strict');
      let requestCount = 0;
      global.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        requestCount++;
        assert.equal(body.max_output_tokens, 2000);
        assert.equal(Object.hasOwn(body, 'max_tokens'), false);
        assert(String(url).endsWith('/responses'));
        const search=body.tools.find(t=>t.name==='search_resources');
        const stats=body.tools.find(t=>t.name==='query_statistics');
        assert(search && stats);
        assert(search.parameters.properties.filters && search.parameters.properties.page && search.parameters.properties.pageSize && search.parameters.properties.sort && search.parameters.properties.top);
        assert(!(stats.parameters.required||[]).includes('month'));
        assert(stats.description.includes('Khi thiếu tháng vẫn gọi tool'));
        assert(stats.parameters.properties.month && stats.parameters.properties.metric && stats.parameters.properties.groupBy && stats.parameters.properties.anyOf);
        assert(!body.tools.some(t=>/confirm|execute|select/i.test(t.name)));
        assert(!search.parameters.properties.bindings && !search.parameters.properties.accountId && !search.parameters.properties.sql);

        return new Response(JSON.stringify({
          id:'resp_test',object:'response',created_at:1,status:'completed',model:${JSON.stringify(model)},
          output:[{type:'message',id:'msg_test',role:'assistant',status:'completed',content:[{type:'output_text',text:'Kiểm tra thành công',annotations:[]}]}],
          usage:{input_tokens:10,output_tokens:5,total_tokens:15,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}
        }),{status:200,headers:{'content-type':'application/json'}});
      };
      const {AiAgentService} = require('./src/ai/ai-agent.service.ts');
      const config={get:key=>key==='ai.apiKey'?'not-a-real-api-key':${JSON.stringify(model)}};
      (async()=>{
        const service=new AiAgentService({},config);
        const model=await service.createModel();
        const response=await model.invoke([{role:'user',content:'Kiểm tra kết nối'}]);
        assert.equal(requestCount,1);
        assert(JSON.stringify(response.content).includes('Kiểm tra thành công'));
      })().catch(error=>{console.error(error.message);process.exitCode=1;});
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
});
