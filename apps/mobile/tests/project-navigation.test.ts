import { describe, expect, it } from "vitest";
import { deriveProjectParents, projectTree, projectAncestors, visibleProjectTree, projectPickerRows, projectSiblingTarget } from "@nexus/client/projectNavigation";
import { moveProject, projectPageControl } from "@nexus/client/projectOrder";

describe("Project page presentation",()=>{
  const normal={offline:false,hasRows:true,loading:false,error:false,hasNext:false};
  it("does not insert a spinner among cached rows during initial revalidation",()=>{
    expect(projectPageControl({...normal,loading:true})).toBeNull();
    expect(projectPageControl({...normal,hasRows:false,loading:true})).toBe("loading");
  });
  it("aggregates Host outage errors and preserves an existing pagination slot",()=>{
    expect(projectPageControl({...normal,offline:true,error:true})).toBeNull();
    expect(projectPageControl({...normal,offline:true,hasNext:true,loading:true})).toBe("disabled-more");
  });
  it("retains actionable retries for individual pages on a reachable Host",()=>{
    expect(projectPageControl({...normal,error:true})).toBe("retry");
    expect(projectPageControl({...normal,hasNext:true})).toBe("more");
    expect(projectPageControl({...normal,hasNext:true,loading:true})).toBe("loading");
  });
});

const projects=[
  {id:"web",name:"Web",path:"/workspace/product/web"},
  {id:"other",name:"Other",path:"/workspace/product-old"},
  {id:"core",name:"Core",path:"/workspace/product/core"},
  {id:"product",name:"Product",path:"/workspace/product"},
  {id:"nested",name:"Tools",path:"/workspace/product/core/tools"},
  {id:"hidden",name:"Hidden",path:null},
];
const order=["other","web","nested","product","core","hidden"];
const parents=deriveProjectParents(projects);
const tree=projectTree(order,parents);
const keys=(rows:ReturnType<typeof projectTree>)=>rows.map(row=>row.key);

describe("nested Project navigation",()=>{
  it("uses the nearest registered directory ancestor and preserves sibling order",()=>{
    expect(Object.fromEntries(parents)).toEqual({web:"product",other:null,core:"product",product:null,nested:"core",hidden:null});
    expect(tree).toEqual([
      {key:"other",parentKey:null,depth:0},
      {key:"product",parentKey:null,depth:0},
      {key:"web",parentKey:"product",depth:1},
      {key:"core",parentKey:"product",depth:1},
      {key:"nested",parentKey:"core",depth:2},
      {key:"hidden",parentKey:null,depth:0},
    ]);
  });
  it("hides descendants on collapse while leaving their own expansion preferences intact",()=>{
    const collapsed=new Set(["product"]);
    expect(keys(visibleProjectTree(tree,key=>!collapsed.has(key)))).toEqual(["other","product","hidden"]);
    collapsed.delete("product");collapsed.add("core");
    expect(keys(visibleProjectTree(tree,key=>!collapsed.has(key)))).toEqual(["other","product","web","core","hidden"]);
  });
  it("reveals ancestors of matches without mutating expansion or including unrelated siblings",()=>{
    expect(projectAncestors(tree,"nested")).toEqual(["nested","core","product"]);
    expect(keys(visibleProjectTree(tree,()=>false,new Set(["nested"])))).toEqual(["product","core","nested"]);
    expect(keys(visibleProjectTree(tree,()=>false,new Set(["web","other"])))).toEqual(["other","product","web"]);
    expect(visibleProjectTree(tree,()=>true,new Set())).toEqual([]);
  });
  it("re-derives children when an ancestor is removed",()=>{
    const remaining=projects.filter(p=>p.id!=="core"&&p.id!=="product");
    const next=deriveProjectParents(remaining);
    expect(next.get("nested")).toBeNull();
    expect(next.get("web")).toBeNull();
    expect(deriveProjectParents(projects.filter(p=>p.id!=="core")).get("nested")).toBe("product");
  });
  it("does not guess hidden, relative, ambiguous or prefix-only paths",()=>{
    const ambiguous=deriveProjectParents([
      {id:"a",path:"/root"},{id:"b",path:"/root/"},{id:"child",path:"/root/child"},
      {id:"prefix",path:"/root2"},{id:"relative",path:"root/child"},{id:"bad",path:"/root/../child"},
      {id:"hidden",path:null},{id:"unknown"},
    ]);
    expect([...ambiguous.values()]).toEqual(Array(8).fill(null));
  });
  it("uses host path syntax and does not reinterpret POSIX backslashes as separators",()=>{
    expect(deriveProjectParents([
      {id:"a",path:"C:\\Projects\\Product"},
      {id:"b",path:"c:/Projects/Product/web"},
      {id:"c",path:"D:/Projects/Product/web"},
      {id:"posix",path:"/tmp/product"},
      {id:"literal",path:"/tmp/product\\web"},
      {id:"nested",path:"/tmp/product/web"},
      {id:"unc",path:"\\\\server\\share\\product"},
      {id:"unc-child",path:"\\\\server\\share\\product\\web"},
    ])).toEqual(new Map([["a",null],["b","a"],["c",null],["posix",null],["literal",null],["nested","posix"],["unc",null],["unc-child","unc"]]));
  });
  it("keeps identical IDs and paths independent across authorized host/device lists",()=>{
    const scoped=new Map<string,string|null>();
    for(const scope of ["host-a:device-1","host-b:device-1","host-a:device-2"]){
      for(const [id,parent] of deriveProjectParents(projects))scoped.set(scope+":"+id,parent?scope+":"+parent:null);
    }
    const rows=projectTree([...scoped.keys()],scoped);
    expect(rows.filter(row=>row.depth===0)).toHaveLength(9);
    expect(rows.find(row=>row.key==="host-b:device-1:web")?.parentKey).toBe("host-b:device-1:product");
  });
  it("treats legacy flat cache, orphan parents and cycles as safe flat entries",()=>{
    expect(projectTree(["old","other"],new Map())).toEqual([{key:"old",parentKey:null,depth:0},{key:"other",parentKey:null,depth:0}]);
    const stale=new Map([["a","b"],["b","a"],["c","removed"],["d","d"]]);
    expect(projectTree(["a","b","c","d"],stale).every(row=>row.depth===0)).toBe(true);
  });
  it("reorders siblings as whole subtrees without altering parentage",()=>{
    const core=tree.findIndex(row=>row.key==="core");
    const web=tree.findIndex(row=>row.key==="web");
    const nested=tree.findIndex(row=>row.key==="nested");
    expect(projectSiblingTarget(tree,web,nested)).toBe(core);
    expect(projectSiblingTarget(tree,nested,0)).toBe(nested);
    expect(projectSiblingTarget(tree,core,0)).toBe(web);
    expect(keys(projectTree(moveProject(order,"core","web"),parents))).toEqual(["other","product","core","nested","web","hidden"]);
    expect(keys(projectTree(moveProject(order,"product","other"),parents))).toEqual(["product","web","core","nested","other","hidden"]);
  });
  it("uses full hierarchy labels for picker choices and disambiguates identical names",()=>{
    const choices=projectPickerRows([
      {id:"child",name:"Product",path:"/workspace/product/core"},
      {id:"parent",name:"Product",path:"/workspace/product"},
      {id:"other",name:"Product",path:"/workspace/other"},
    ]);
    expect(choices.map(row=>[row.key,row.label])).toEqual([
      ["parent","Product (/workspace/product)"],["child","Product / Product"],["other","Product (/workspace/other)"],
    ]);
  });
});
