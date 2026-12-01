import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';

// The same body/error/deadline lifecycle serves Unix sockets and HTTP(S).
// Never put raw network exceptions, response bodies or credentials in errors.
export function requestServiceJson({ url, socketPath, path, headers, payload, timeoutMs = RESULT_TOOL_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let req, response, timer, settled=false;
    function finish(error, value) {
      if(settled)return;settled=true;clearTimeout(timer);
      if(error){
        req?.destroy();response?.destroy();
        reject(new Error(error==='timeout'?'data_mcp_service_transport_timeout':'data_mcp_service_transport_failed'));
      }else resolve(value);
    }
    try {
      if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw new Error();
      const body=JSON.stringify(payload);
      const options={method:'POST',headers:{...headers,'content-length':Buffer.byteLength(body)}};
      const receive=res=>{
        response=res;const chunks=[];const ok=res.statusCode>=200&&res.statusCode<300;
        res.on('error',()=>finish('response'));
        res.on('aborted',()=>finish('response'));
        res.on('close',()=>{if(!res.complete)finish('response');});
        res.on('data',chunk=>{if(!settled&&ok)chunks.push(chunk);});
        res.on('end',()=>finish(null,{ok,status:res.statusCode,
          text:async()=>ok?Buffer.concat(chunks).toString('utf8'):''}));
      };
      if(socketPath)req=httpRequest({...options,socketPath,path},receive);
      else {
        const endpoint=new URL(url);
        const transport=endpoint.protocol==='https:'?httpsRequest:httpRequest;
        req=transport(endpoint,options,receive);
      }
      req.on('error',()=>finish('request'));
      timer=setTimeout(()=>finish('timeout'),timeoutMs);timer.unref?.();
      req.end(body);
    }catch{finish('request');}
  });
}
