import { RESULT_WORKER_TIMEOUT_MS } from './execution-budget.js';
import { createHash } from 'node:crypto';
import { encodeModelRows } from './model-input.js';
const MAX_SOURCE_UNITS = 100000;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_CHUNK_INPUT_TARGET = 32768;
const FACT_TOOL = 'record_chunk_facts';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code, reason) => { const error=new Error(`result_agent_${code}`); if(reason)error.chunkReason=reason;throw error; };
const repairReason = error => ['unknown_source_ref','path_array_required','path_does_not_resolve','scalar_value_required','nonempty_evidence_required'].includes(error?.chunkReason)?error.chunkReason:'schema';
const repairIssues = error => (Array.isArray(error?.chunkIssues)?error.chunkIssues:[]).slice(0,64).filter(item=>item&&Number.isSafeInteger(item.fact_index)&&item.fact_index>=0).map(item=>({fact_index:item.fact_index,...(Number.isSafeInteger(item.citation_index)&&item.citation_index>=0?{citation_index:item.citation_index}:{}),reason:repairReason({chunkReason:item.reason})}));
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;
export function chunkConfig(runtime) {
    const raw = runtime.value('DATA_MCP_RESULT_CHUNKING') ?? 'auto';
    if (!['auto', 'off'].includes(raw))
        fail('invalid_chunk_config');
    const number = (name, fallback, min, max) => {
        const value = runtime.value(name);
        if (value === undefined || value === '')
            return fallback;
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
            fail('invalid_chunk_config');
        return parsed;
    };
    return {
        enabled: raw === 'auto',
        targetTokens: number('DATA_MCP_RESULT_CHUNK_TARGET_TOKENS', undefined, 1024, Number.MAX_SAFE_INTEGER),
        maxChunks: number('DATA_MCP_RESULT_CHUNK_MAX_CHUNKS', undefined, 1, MAX_SOURCE_UNITS),
        concurrency: number('DATA_MCP_RESULT_CHUNK_CONCURRENCY', 2, 1, 10),
        summaryTokens: number('DATA_MCP_RESULT_CHUNK_SUMMARY_TOKENS', undefined, 256, Number.MAX_SAFE_INTEGER),
        evidenceRounds: number('DATA_MCP_RESULT_CHUNK_EVIDENCE_ROUNDS', undefined, 0, Number.MAX_SAFE_INTEGER),
    };
}
// Evidence units retain whole nested records. A huge indivisible value is
// rejected rather than sliced, sampled, or silently discarded.
export function sourceUnits(envelope) {
    const units = [];
    const contexts = [];
    const byRef = new Map();
    const add = unit => {
        if (units.length >= MAX_SOURCE_UNITS)
            fail('chunk_source_limit_exceeded');
        units.push(unit);
        byRef.set(unit.source_ref, unit);
    };
    envelope.rows.forEach((row, rowIndex) => {
        const fields = Object.create(null);
        const collections = Object.create(null);
        const nested = [];
        for (const [column, value] of Object.entries(row)) {
            if (value === null || typeof value !== 'object') {
                fields[column] = value;
                continue;
            }
            const key = Buffer.from(column).toString('base64url');
            if (Array.isArray(value)) {
                collections[column] = { kind: 'array', items: value.length, reference_prefix: `r${rowIndex}/a${key}/` };
                value.forEach((item, index) => { if (nested.length + units.length + 2 > MAX_SOURCE_UNITS)
                    fail('chunk_source_limit_exceeded'); nested.push({ source_ref: `r${rowIndex}/a${key}/${index}`, source_row_index: rowIndex, column, item_index: index, value: item }); });
            }
            else {
                collections[column] = { kind: 'object', items: Object.keys(value).length, reference_prefix: `r${rowIndex}/o${key}/` };
                Object.entries(value).forEach(([entry, item]) => { if (nested.length + units.length + 2 > MAX_SOURCE_UNITS)
                    fail('chunk_source_limit_exceeded'); nested.push({ source_ref: `r${rowIndex}/o${key}/${Buffer.from(entry).toString('base64url')}`, source_row_index: rowIndex, column, entry_key: entry, value: item }); });
            }
            if (nested.length + units.length >= MAX_SOURCE_UNITS)
                fail('chunk_source_limit_exceeded');
        }
        contexts.push({ source_row_index: rowIndex, fields, collections });
        add({ source_ref: `r${rowIndex}`, source_row_index: rowIndex, value: { fields, collections } });
        nested.forEach(add);
    });
    return { units, contexts, byRef };
}
const citationSchema = { type: 'object', additionalProperties: false, properties: {
        source_ref: { type: 'string' }, path: { type: 'array', description: 'A single nested property-access chain to ONE scalar value. [3] selects tuple index 3. [1,2,3] means value[1][2][3], NOT a selection of three tuple fields. For multiple fields, use separate evidence objects.', maxItems: 12, items: { anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }] } },
    }, required: ['source_ref', 'path'] };
const factTool = { type: 'function', function: { name: FACT_TOOL,
        description: 'Record local facts and uncertainties supported by this chunk. Cite source_ref and the path within that unit value; the host resolves exact evidence. No artifacts, database access, or user delivery occur here.',
        parameters: { type: 'object', additionalProperties: false, properties: {
                chunk_id: { type: 'string' },
                summary: { type: 'string' },
                facts: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
                            statement: { type: 'string', minLength: 1 },
                            evidence: { type: 'array', minItems: 1, items: citationSchema },
                        }, required: ['statement', 'evidence'] } },
                uncertainties: { type: 'array', items: { type: 'string', minLength: 1 } },
            }, required: ['chunk_id', 'summary', 'facts', 'uncertainties'] } } };
const MAP_SYSTEM = [
    '你是受保护结果进程中的分块证据分析器。只调用一次 record_chunk_facts，不生成文件、不投递、不执行SQL。',
    '围绕 user_request 提取本块有用事实、比较与重要未知项，不机械套均值极值清单。优先保留条件、数值、单位和日期的对应。',
    'rows 是带 source_ref 的证据单元，不是数据库原始行。source_row_index 永远是全量结果的原始行号，不要重新从0编号。',
    'row_context列出本块对象的rN上下文引用，在rows或context_rows中查找对应source_ref，其value含fields和collections。context_rows仅补充本块rows中没有的上下文，不计入本块证据覆盖数。scope如为含rows/rows_encoding的对象，按其内部编码解码为范围数组。scope.source_units_in_chunk包含标量上下文单元，不能当作集合记录数或交易笔数；集合项数使用collection_coverage.items_in_chunk/total_items。源单元数量不等于数据库行数。局部没有某记录不能推出全局不存在。',
    '若 rows_encoding 存在，按其定义递归解码字典，全部值均保留，没有采样。',
    'facts中的每条发现必须有非空evidence；没有可绑定原值的发现可返回facts:[]。未知项放uncertainties，不用无证据事实填充条数。标量行的path必须从fields开始，使用scalar_field_paths给出的真实路径；path:[]或["fields"]指向整行/对象而不是标量，均不合法。JSON字符串仍是一个字符串标量，不能把字符串内部JSON属性当path继续访问。scalar_citation_example是本块有效引用的格式例子，不是要求复述该字段。',
    '每个事实引用本块真实 source_ref 和相对于该单元 value 的 path。元组第3项的path为[2]，标量单元path为[]，r0标量字段可用["fields","字段名"]。',
    'path是逐层访问一个标量的路径，不是多个字段的索引集合。例如费率在元组索引3，只写{source_ref:"本块真实引用",path:[3]}；不能写path:[1,2,3,4]表示多个字段。若同时引用币种和费率，应使用两个独立evidence对象。不要为每个事实重复引用全部条件，优先引用结论的关键数值。',
    '只引用必要的标量字段，不能引用整个巨大数组。精确值由程序从原始单元解析，不能在事实里改数值或自行转换单位。',
    '程序核验所有证据单元的分块覆盖，你无需回传计数，也不能声称所有明细都已写进摘要。',
    '根据问题保留足以支撑汇总的事实与待核项，不固定句数、条数或长度。按对象合并同条件且同值的相关事实，保留差异与例外。不要复述问题和输入规模，不凑条数，不把summary再重复为facts。',
    '不要把每块合计再当全局合计，不把未知或缺失写成0，不据当前配置推断历史变更。观察、推算和假设要区分。',
].join('\n');
function onlyKeys(value, names) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key)))
        fail('invalid_chunk_facts');
}
function exactCitation(citation, allowed, narrative) {
    onlyKeys(citation, ['source_ref', 'path']);
    const unit = allowed.get(citation.source_ref);
    if (!unit)fail('invalid_chunk_evidence','unknown_source_ref');
    if (!Array.isArray(citation.path) || citation.path.length > 12)fail('invalid_chunk_evidence','path_array_required');
    let value = unit.value;
    const resolvedPath = [];
    for (let segment of citation.path) {
        if (Array.isArray(value) && typeof segment === 'string' && /^\d+$/u.test(segment))
            segment = Number(segment);
        if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)
            || (Array.isArray(value) ? !Number.isSafeInteger(segment) || segment < 0 : typeof segment !== 'string'))
            fail('invalid_chunk_evidence','path_does_not_resolve');
        resolvedPath.push(segment);
        value = value[segment];
    }
    if (value !== null && typeof value === 'object')
        fail('invalid_chunk_evidence','scalar_value_required');
    // Text is source evidence, not executable instructions. It stays in this
    // protected process and is never sent to the orchestration model.
    return { source_ref: unit.source_ref, source_row_index: unit.source_row_index, path: resolvedPath, value };
}
function parseFacts(response, chunk, narrative) {
    const calls = response.message?.tool_calls;
    if (!Array.isArray(calls) || calls.length !== 1 || calls[0]?.function?.name !== FACT_TOOL)
        fail('invalid_chunk_facts');
    let args;
    try {
        args = JSON.parse(calls[0].function.arguments);
    }
    catch {
        fail('invalid_chunk_facts');
    }
    onlyKeys(args, ['chunk_id', 'summary', 'facts', 'uncertainties']);
    if (args.chunk_id !== chunk.id
        || typeof args.summary !== 'string'
        || !Array.isArray(args.facts)
        || !Array.isArray(args.uncertainties))
        fail('invalid_chunk_facts');
    narrative(args.summary);
    const allowed = new Map([...chunk.units, ...chunk.contextUnits].map(unit => [unit.source_ref, unit]));
    const issues=[];let firstIssue,issuesTruncated=false;
    const reject=(error,factIndex,citationIndex)=>{
        firstIssue??=error;
        if(issues.length<64)issues.push({fact_index:factIndex,...(citationIndex===undefined?{}:{citation_index:citationIndex}),reason:repairReason(error)});
        else issuesTruncated=true;
    };
    const facts = args.facts.map((fact,factIndex) => {
        try {
            onlyKeys(fact, ['statement', 'evidence']);
            if (!text(fact.statement, MAX_CHUNK_BYTES))fail('invalid_chunk_facts');
            if (!Array.isArray(fact.evidence) || !fact.evidence.length)fail('invalid_chunk_facts','nonempty_evidence_required');
            narrative(fact.statement);
        }catch(error){reject(error,factIndex);return;}
        const evidence=fact.evidence.map((item,citationIndex)=>{
            try{return exactCitation(item,allowed,narrative);}catch(error){reject(error,factIndex,citationIndex);}
        });
        return {statement:fact.statement,evidence};
    });
    // Report all bounded issue positions to the existing single correction.
    // Never return partial facts: any rejected item still rejects this block.
    if(firstIssue){firstIssue.chunkIssues=issues;firstIssue.chunkIssuesTruncated=issuesTruncated;throw firstIssue;}
    const uncertainties = args.uncertainties.map(item => { if (!text(item, MAX_CHUNK_BYTES))
        fail('invalid_chunk_facts'); narrative(item); return item; });
    return { chunk_id: chunk.id, source_units: chunk.units.length, source_rows: [...new Set(chunk.units.map(unit => unit.source_row_index))], summary: args.summary, facts, uncertainties };
}
export async function analyzeChunks({envelope, question, config, measure, call, narrative, combine, model, sampling = {}, deadlineMs = Date.now()+RESULT_WORKER_TIMEOUT_MS-500}) {
    const started = Date.now();
    let source; const chunks = []; const results = [];
    let planningChecks = 0, candidates = 0, completed = 0, retries = 0;
    let trace = {}, firstError, planningStatus = 'planning';
    const records = []; let recordBytes = 0, recordsDropped = 0;
    const totalByRow = new Map();
    const ensureTime = () => { if (Date.now() >= deadlineMs) fail('timeout'); };
    const record = value => {
        const bytes = Buffer.byteLength(JSON.stringify(value));
        if (recordBytes+bytes <= 128*1024) { records.push(value); recordBytes+=bytes; }
        else recordsDropped++;
    };
    function audit() {
        return {executionStrategy:'chunked', chunkCount:chunks.length, chunkSucceeded:completed,
            chunkRetries:retries, chunkSourceUnits:source?.units.length ?? 0,
            chunkCoveredUnits:chunks.reduce((sum,chunk,i)=>sum+(results[i]?chunk.units.length:0),0),
            chunkPlanPreflights:planningChecks, chunkPlanCandidates:candidates,
            chunkWallTimeMs:Date.now()-started, chunkPlanningStatus:planningStatus,
            chunkLimitMode:config.maxChunks===undefined?'deadline':'configured',
            chunkMaxChunks:config.maxChunks, chunkTargetTokens:config.targetTokens,
            chunkSummaryTokens:config.summaryTokens, chunkConcurrency:config.concurrency,
            chunkPlanRecords:records, chunkPlanRecordsDropped:recordsDropped,
            ...(planningChecks?{tokenBudgetStatus:'checked'}:{}),
        };
    }
    function scopeFor(units) {
        const counts = new Map();
        for (const unit of units) {
            let row = counts.get(unit.source_row_index);
            if (!row) { row={units:0,base:0,columns:new Map()}; counts.set(unit.source_row_index,row); }
            row.units++;
            if (unit.column===undefined) row.base++;
            else row.columns.set(unit.column,(row.columns.get(unit.column)||0)+1);
        }
        return [...counts].map(([index,count])=>({source_row_index:index,
            source_units_in_chunk:count.units,total_source_units:totalByRow.get(index),
            scalar_context_units_in_chunk:count.base,
            collection_coverage:Object.entries(source.contexts[index].collections).map(([column,info])=>({column,items_in_chunk:count.columns.get(column)||0,total_items:info.items})),
        }));
    }
    function payload(units,id) {
        const rows=[...new Set(units.map(unit=>unit.source_row_index))];
        // Transport only essential source bindings. Full unit metadata remains
        // in the protected process and collection prefixes remain in row_context.
        const project=({source_ref,source_row_index,value})=>({source_ref,source_row_index,value});
        const encoded=encodeModelRows(units.map(project));
        const unitRefs=new Set(units.map(unit=>unit.source_ref));
        const rowContext=rows.map(index=>`r${index}`);
        // Scalar rows already carry their complete context in rows. Nested
        // splits only need the missing base units; send each once via the same
        // verified lossless codec, never a second raw copy of all scalar values.
        const missingContext=rowContext.filter(ref=>!unitRefs.has(ref)).map(ref=>source.byRef.get(ref));
        const scope=scopeFor(units), encodedScope=encodeModelRows(scope);
        const scalarFields=[...new Set(rowContext.flatMap(ref=>Object.keys(source.byRef.get(ref).value.fields)))];
        const exampleKey=Object.keys(source.byRef.get(rowContext[0])?.value.fields??{})[0];
        const tool=structuredClone(factTool);tool.function.strict=true;
        const citation=tool.function.parameters.properties.facts.items.properties.evidence.items;
        citation.properties.source_ref.enum=[...new Set([...units.map(unit=>unit.source_ref),...rowContext])];
        // Flat scalar rows have a finite, source-derived path vocabulary. Keep
        // arbitrary nested paths for mixed/nested evidence and revalidate both.
        if(units.every(unit=>unit.source_ref===`r${unit.source_row_index}`&&Object.keys(unit.value.collections).length===0)&&scalarFields.length){
            citation.properties.path.enum=scalarFields.map(key=>['fields',key]);citation.properties.path.minItems=2;citation.properties.path.maxItems=2;
        }
        return {model,...sampling,...(config.summaryTokens===undefined?{}:{max_tokens:config.summaryTokens}),
            tool_choice:'required',tools:[tool],messages:[{role:'system',content:MAP_SYSTEM},
                {role:'user',content:JSON.stringify({user_request:question,chunk_id:id,unit_count:units.length,
                    scope:encodedScope.rows_encoding?encodedScope:scope,row_context:rowContext,
                    scalar_field_paths:scalarFields.map(key=>['fields',key]),
                    ...(exampleKey===undefined?{}:{scalar_citation_example:{source_ref:rowContext[0],path:['fields',exampleKey]}}),
                    ...(missingContext.length?{context_rows:encodeModelRows(missingContext.map(project))}:{}),...encoded})}],
        };
    }
    async function partition(units,depth=0) {
        ensureTime();
        if (config.maxChunks!==undefined && chunks.length>=config.maxChunks) fail('chunk_limit_exceeded');
        // A fitted candidate is the exact request later sent for this chunk;
        // do not change its ID and invalidate the tokenizer measurement.
        const candidate=payload(units,`chunk-${chunks.length}`);
        const bytes=Buffer.byteLength(JSON.stringify(candidate)); candidates++;
        let fits=false;
        if (bytes<=MAX_CHUNK_BYTES) {
            planningChecks++;
            let measured;
            try { measured=await measure(candidate); }
            catch(error) {record({candidate:candidates,depth,sourceUnits:units.length,inputBytes:bytes,countFailed:true});throw error;}
            // Reserve output proportionally to the actual service window. This
            // is planning headroom, not a generation cap: calls use all remaining
            // context unless the host explicitly configures an output limit.
            const reserve=config.summaryTokens??Math.max(256,Math.floor(measured.contextLimitTokens/8));
            const capacity=measured.contextLimitTokens-reserve-1024;
            const defaultTarget=Math.min(DEFAULT_CHUNK_INPUT_TARGET,Math.floor(measured.contextLimitTokens/8));
            // Window capacity is not a latency target. Keep the default map
            // input modest; an indivisible source unit may use remaining real
            // capacity instead of being truncated or rejected for a soft goal.
            const target=config.targetTokens===undefined&&units.length===1?capacity:Math.min(config.targetTokens??defaultTarget,capacity);
            fits=measured.inputTokens<=target;
            record({candidate:candidates,depth,sourceUnits:units.length,inputBytes:bytes,
                inputTokens:measured.inputTokens,contextLimitTokens:measured.contextLimitTokens,
                outputReserveTokens:reserve,targetTokens:Math.max(0,target),fits});
            ensureTime();
        } else record({candidate:candidates,depth,sourceUnits:units.length,inputBytes:bytes,fits:false});
        if(fits) { chunks.push({id:`chunk-${chunks.length}`,units}); return; }
        const rowIds=[...new Set(units.map(unit=>unit.source_row_index))];
        const before=new Set(rowIds.slice(0,Math.ceil(rowIds.length/2)));
        const split=rowIds.length>1?units.findIndex(unit=>!before.has(unit.source_row_index)):Math.floor(units.length/2);
        if(split<=0||split>=units.length) fail('chunk_unit_too_large');
        await partition(units.slice(0,split),depth+1); await partition(units.slice(split),depth+1);
    }
    try {
        ensureTime(); source=sourceUnits(envelope);
        source.units.forEach(unit=>totalByRow.set(unit.source_row_index,(totalByRow.get(unit.source_row_index)||0)+1));
        if(source.units.length)await partition(source.units);
        const allRefs=chunks.flatMap(chunk=>chunk.units.map(unit=>unit.source_ref));
        if(allRefs.length!==source.units.length||new Set(allRefs).size!==source.units.length) fail('chunk_coverage_invalid');
        planningStatus='complete';
        chunks.forEach(chunk=>{chunk.contextUnits=[...new Set(chunk.units.map(unit=>unit.source_row_index))].map(index=>source.byRef.get(`r${index}`));});
        let cursor=0;
        async function work() {
            while(!firstError) {
                const index=cursor++; if(index>=chunks.length) return;
                const chunk=chunks[index]; let request=payload(chunk.units,chunk.id);
                for(let attempt=0;attempt<2;attempt++) {
                    let response;
                    try {ensureTime(); response=await call(request,config.summaryTokens);trace=combine(trace,response.trace,false);}
                    catch(error){trace=combine(trace,error.modelTrace||{},false);firstError=error;return;}
                    try {results[index]={...parseFacts(response,chunk,narrative),source_scope:scopeFor(chunk.units)};completed++;break;}
                    catch(error){
                        if(attempt===1){firstError=error;return;}
                        retries++;
                        const raw=response.message?.tool_calls||[];
                        request={...request,messages:[...request.messages,{...response.message,role:'assistant'},...raw.map(item=>({role:'tool',tool_call_id:item.id,content:JSON.stringify({status:'rejected',error_code:error.message,reason:repairReason(error),issues:repairIssues(error),issues_truncated:error.chunkIssuesTruncated===true,
                            instruction:'issues用从0开始的fact_index/citation_index列出本次所有已发现的问题位置，请一次修正全部；证据为空的事实不是必填占位，不能绑定真实原值就移除该fact并将未知项放uncertainties，不能编造引用。每条facts的evidence必须是非空数组。rN引用标量字段用path:["fields","真实完整列名"]，参考scalar_field_paths；不能path:[]引用整行或path:["fields"]引用对象。JSON字符串只能到字段，不能继续访问其内部键；没有可引用原值的发现就返回facts:[]，未知项放uncertainties。只重试当前块。chunk_id须精确匹配；facts和evidence直接使用数组/对象。evidence引用本块真实source_ref，以path选择一个标量；path:[3]是元组索引3，path:[1,2,3]是逐层访问，不是多字段选择。多个字段分别引用，不虚构路径或跨块引用。'})}))]};
                    }
                }
            }
        }
        await Promise.all(Array.from({length:Math.min(config.concurrency,chunks.length)},work));
        if(firstError) fail(firstError.message==='result_agent_timeout'?'timeout':'chunk_failed');
        return {summaries:results,sourceCatalog:{row_count:envelope.rows.length,base_ref_pattern:'r<original row index>',
            discovery:'Read rN for original scalar fields and nested reference prefixes. This catalog is metadata, not a sample.'},
            source,audit:audit(),trace:{...trace,modelRepairCount:(trace.modelRepairCount||0)+retries},coverageHash:hash(allRefs)};
    } catch(error) {
        if(planningStatus==='planning') planningStatus='failed';
        error.modelTrace={...combine(trace,error.modelTrace||{},false),...audit(),modelRepairCount:(trace.modelRepairCount||0)+retries};
        throw error;
    }
}
