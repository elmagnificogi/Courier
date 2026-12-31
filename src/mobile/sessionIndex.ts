import { sha } from "./store";

type Row = {key:string; title:string; project:string; selected:boolean; projectKey?:string; projectLabel?:string};
type Snapshot = { version:string; rows:Row[] };
type Patch = { base:string; rows:Row[]; removed:string[]; selected:string[]; order?:string[] };
const pageSize = 128;

function changes(before:Snapshot, rows:Row[]):Patch | undefined {
  const old=new Map(before.rows.map(row=>[row.key,row]));
  const keys=new Set(rows.map(row=>row.key));
  if (keys.size!==rows.length || old.size!==before.rows.length) return;
  const added:string[]=[];
  const updated=rows.filter(row=>{
    const prev=old.get(row.key);
    if (!prev) added.push(row.key);
    return !prev || row.title!==prev.title || row.project!==prev.project ||
      row.projectLabel!==prev.projectLabel || row.projectKey!==prev.projectKey;
  });
  const removed=before.rows.filter(row=>!keys.has(row.key)).map(row=>row.key);
  if (updated.length+removed.length>pageSize) return;
  const patch:Patch={base:before.version,rows:updated,removed,selected:rows.filter(row=>row.selected).map(row=>row.key)};
  const order=[...old.keys()].filter(key=>keys.has(key)).concat(added);
  if (rows.some((row,i)=>row.key!==order[i])) patch.order=rows.map(row=>row.key);
  const length=JSON.stringify(patch).length;
  if (length>128000 || (patch.order || removed.length || updated.length) && length>=JSON.stringify(rows).length) return;
  return patch;
}

// One bounded set of complete indexes per connection. Unknown versions fall
// back to ordered pages. Neither previews nor failed reads become delta bases.
export class SessionIndex {
  private readonly snapshots=new Map<string,Snapshot>();
  *frames(target:string,rows:Row[],incomplete:boolean,known?:string) {
    const previous=this.snapshots.get(target);
    const version=incomplete ? undefined : sha(JSON.stringify(rows));
    if (version) {
      this.snapshots.delete(target);
      this.snapshots.set(target,{version,rows});
      if (this.snapshots.size>16) this.snapshots.delete(this.snapshots.keys().next().value!);
      if (version===known) { yield {version,unchanged:true}; return; }
      if (previous && previous.version===known) {
        const patch=changes(previous,rows);
        if (patch) { yield {version,...patch}; return; }
      }
    }
    if (rows.length<=pageSize) { yield {rows,incomplete,version}; return; }
    for (let offset=0;offset<rows.length;offset+=pageSize) {
      const partial=offset+pageSize<rows.length;
      yield {rows:rows.slice(offset,offset+pageSize),offset,partial,
        ...(!partial ? {incomplete,version} : {})};
    }
  }
}
