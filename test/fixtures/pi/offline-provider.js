import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function fixture(pi) {
  pi.registerCommand('room-fixture-exit', { description:'End this test session', handler:(_args,ctx)=>ctx.shutdown() });
  pi.registerProvider('room-offline-fixture', {
    name:'Room deterministic offline fixture', baseUrl:'http://127.0.0.1:1', api:'room-offline-fixture',
    apiKey:'unused-offline-placeholder',
    models:[{ id:'fixture', name:'Fixture', reasoning:false, input:['text'], contextWindow:65536, maxTokens:512,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0} }],
    streamSimple(model,context,options) {
      const stream=createAssistantMessageEventStream();
      const message={ role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,
        timestamp:Date.now(),stopReason:'stop',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
          cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}} };
      const respond=async()=>{
        stream.push({type:'start',partial:message});
        const last=context.messages.at(-1);
        const text=typeof last.content==='string'?last.content:last.content.map(block=>block.text??'').join('\n');
        let result={type:'text',text:'Room fixture completed.'};
        if(last.role!=='toolResult' && text.includes('ROOM-OFFLINE-HOLD')) {
          const until=Date.now()+18000;
          while (!existsSync(join(process.env.ROOM_HOME,'release-fixture')) && !options?.signal?.aborted) {
            if(Date.now()>until)throw new Error('Timed out waiting for test release.');
            await delay(50);
          }
        } else if(last.role!=='toolResult' && text.includes('ROOM-OFFLINE-MENTION')) {
          const match=/^(?:消息 ID|Message ID): ([^\n]+)/m.exec(text);
          if(!match)throw new Error('Room envelope has no message ID.');
          result={type:'toolCall',id:'offline-fixture-reply',name:'room_reply',
            arguments:{messageId:match[1],text:'ROOM-OFFLINE-ANSWER'}};
        } else if(last.role==='user' && text.includes('帮我查看同行')) {
          result={type:'toolCall',id:'offline-fixture-peers',name:'room_peers',arguments:{verbose:true}};
        }
        message.content.push(result);
        if(result.type==='toolCall') {
          message.stopReason='toolUse';
          stream.push({type:'toolcall_start',contentIndex:0,partial:message});
          stream.push({type:'toolcall_delta',contentIndex:0,delta:JSON.stringify(result.arguments),partial:message});
          stream.push({type:'toolcall_end',contentIndex:0,toolCall:result,partial:message});
        } else {
          stream.push({type:'text_start',contentIndex:0,partial:message});
          stream.push({type:'text_delta',contentIndex:0,delta:result.text,partial:message});
          stream.push({type:'text_end',contentIndex:0,content:result.text,partial:message});
        }
        stream.push({type:'done',reason:message.stopReason,message});
        stream.end();
      };
      respond().catch(error=>{
        message.stopReason='error';message.errorMessage=error.message;
        stream.push({type:'error',reason:'error',error:message});stream.end();
      });
      return stream;
    }
  });
}
