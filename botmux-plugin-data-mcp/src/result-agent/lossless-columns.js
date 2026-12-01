// Model-readable JSON encoding; tools keep the original rows. Literal values
// never interpret reserved marker keys, so business objects cannot collide with
// this codec's structure. Integer strings use BigInt and retain their type.
const size = value => Buffer.byteLength(JSON.stringify(value));
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const canonicalInteger = value => typeof value==='string' && /^-?(?:0|[1-9]\d*)$/u.test(value) && value!=='-0';
function integerSequence(values) {
  if(values.length<3)return;
  const strings=values.every(canonicalInteger);
  if(!strings&&!values.every(v=>Number.isSafeInteger(v)&&!Object.is(v,-0)))return;
  const start=BigInt(values[0]),step=BigInt(values[1])-start;
  if(!values.every((v,i)=>BigInt(v)===start+step*BigInt(i)))return;
  return {kind:'integer_sequence',length:values.length,start:String(start),step:String(step),value_type:strings?'string':'number'};
}
function shape(value) {
  return Array.isArray(value)?'array:'+value.length:value&&typeof value==='object'?'object:'+JSON.stringify(Object.keys(value)):typeof value;
}
function encodeItem(value,depth) {
  const literal={literal:value};
  if(depth>24||!value||typeof value!=='object'||size(value)<256)return literal;
  const encoded=Array.isArray(value)?{array:encodeColumn(value,depth+1)}
    :{object:Object.entries(value).map(([key,item])=>[key,encodeItem(item,depth+1)])};
  return size(encoded)<size(literal)?encoded:literal;
}
function encodeColumn(values,depth=0) {
  let best={kind:'values',values};let bytes=size(best);
  if(!values.length||depth>24)return best;
  const consider=candidate=>{if(!candidate)return;const n=size(candidate);if(n<bytes){best=candidate;bytes=n;}};
  if(values.every(v=>same(v,values[0])))consider({kind:'constant',length:values.length,value:values[0]});
  consider(integerSequence(values));
  const dictionary=[],indices=[],known=new Map();const runs=[];
  for(const value of values){
    const key=JSON.stringify(value);if(!known.has(key)){known.set(key,dictionary.length);dictionary.push(value);}indices.push(known.get(key));
    if(runs.length&&same(runs.at(-1)[1],value))runs.at(-1)[0]++;else runs.push([1,value]);
  }
  consider({kind:'dictionary',values:dictionary,indices});
  consider({kind:'runs',runs});
  if(values.length>1 && values.every(Array.isArray) && values.every(v=>v.length===values[0].length)) {
    consider({kind:'tuple_columns',length:values.length,columns:Array.from({length:values[0].length},(_,index)=>encodeColumn(values.map(v=>v[index]),depth+1))});
  }
  if(values.length>1&&values.every(v=>v&&typeof v==='object'&&!Array.isArray(v))){
    const keys=Object.keys(values[0]);
    if(values.every(v=>JSON.stringify(Object.keys(v))===JSON.stringify(keys)))consider({kind:'record_columns',length:values.length,keys,columns:keys.map(key=>encodeColumn(values.map(v=>v[key]),depth+1))});
  }
  // Per-object nested arrays often have different lengths. Encode each in its
  // own orientation rather than transposing different merchants together.
  if(values.length<=64&&values.some(v=>v&&typeof v==='object'))consider({kind:'items',items:values.map(v=>encodeItem(v,depth+1))});
  const groups=[];
  for(const value of values){const key=shape(value);if(groups.length&&groups.at(-1).key===key)groups.at(-1).values.push(value);else groups.push({key,values:[value]});}
  if(groups.length>1&&groups.length<=64)consider({kind:'segments',segments:groups.map(g=>encodeColumn(g.values,depth+1))});
  return best;
}
function decodeItem(item) {
  if(Object.hasOwn(item,'literal'))return item.literal;
  if(item.array)return decodeColumn(item.array);
  if(item.object)return Object.fromEntries(item.object.map(([key,value])=>[key,decodeItem(value)]));
  throw new Error('invalid_lossless_columns');
}
export function decodeColumn(column) {
  switch(column.kind){
    case 'values':return column.values;
    case 'constant':return Array.from({length:column.length},()=>column.value);
    case 'integer_sequence':return Array.from({length:column.length},(_,i)=>{const value=BigInt(column.start)+BigInt(column.step)*BigInt(i);return column.value_type==='string'?String(value):Number(value);});
    case 'dictionary':return column.indices.map(index=>column.values[index]);
    case 'runs':return column.runs.flatMap(([count,value])=>Array.from({length:count},()=>value));
    case 'items':return column.items.map(decodeItem);
    case 'segments':return column.segments.flatMap(decodeColumn);
    case 'tuple_columns':{
      const columns=column.columns.map(decodeColumn);if(columns.some(c=>c.length!==column.length))throw new Error('invalid_lossless_columns');
      return Array.from({length:column.length},(_,i)=>columns.map(c=>c[i]));
    }
    case 'record_columns':{
      const columns=column.columns.map(decodeColumn);if(columns.length!==column.keys.length||columns.some(c=>c.length!==column.length))throw new Error('invalid_lossless_columns');
      return Array.from({length:column.length},(_,i)=>Object.fromEntries(column.keys.map((key,j)=>[key,columns[j][i]])));
    }
    default:throw new Error('invalid_lossless_columns');
  }
}
const INSTRUCTIONS='lossless-columns-v2: rows is a column codec. Decode by kind: values contains literal JSON values; constant repeats value length times; integer_sequence has exact start+step*i for i=0..length-1 and value_type string/number (do not round integer strings); dictionary selects literal values by each indices element; runs concatenates [count,literal value]; segments concatenates decoded segments; items decodes each item as literal, array(column codec), or object([[key,encoded item],...]); tuple_columns zips decoded columns into tuples by original index; record_columns zips columns with keys into original objects by index. ALL rows, nested values, order, nulls and types are preserved. This is not sampling. Original row indices and original columns still bind artifact tools.';
export function encodeColumnRows(rows) {
  const original=JSON.stringify(rows);
  if(Buffer.byteLength(original)<32768)return null;
  const encoded=encodeColumn(rows);
  const candidate={rows:encoded,rows_encoding:INSTRUCTIONS};
  if(size(candidate)>=Buffer.byteLength(original)*0.85)return null;
  // Verify the actual representation before a model sees it. Artifact tools
  // never use a decoded approximation or model-rewritten values.
  if(JSON.stringify(decodeColumn(encoded))!==original)throw new Error('result_agent_lossless_compression_invalid');
  return candidate;
}
