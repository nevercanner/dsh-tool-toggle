import { apply } from './lib/index.js'
const handlers = new Map(); const known = new Set(['read']); const allows = new Map(); const warns = []
const emit = (t,p)=>{ for (const fn of handlers.get(t)??[]) fn(p) }
const mkTools=(id)=>({ restrict(f){ console.log('restrict called', id, f.allow?.length); allows.set(id,[...(f.allow??[])]); emit('tools/change'); return ()=>{} },
  schemas:()=>[...known].map(n=>({name:n,description:n})), register:(d)=>{ console.log('register', d.name); known.add(d.name); return ()=>{} } })
const agents=new Map()
const ctx={ logger:{warn:(m)=>{warns.push(String(m));console.log('WARN',m)},info(){},debug(){} },
  on(t,fn){ const l=handlers.get(t)??[]; l.push(fn); handlers.set(t,l) },
  provide(){}, get(){}, agents:{get:id=>agents.get(id),list:()=>[...agents.values()]},
  tools:{ register:(d)=>{console.log('ctx.register',d.name);known.add(d.name);return ()=>{}}, schemas:()=>[...known].map(n=>({name:n,description:n})),
    view:(a)=>({knownNames:new Set(known), visible:new Map()}) } }
apply(ctx,{enabled:true,coreTools:['read'],groups:{},defaultAllow:[],defaultDeny:[],turnScoped:true,gate:{enabled:false,limit:3,showInUi:false},cleanup:{enabled:false},diagnostics:{enabled:false,path:'x'}})
const agent={ id:'a', session:{log:[]}, ctx:{ tools: mkTools('a') } }
agents.set('a',agent)
emit('agent/created',{agent})
console.log('known:', [...known])
console.log('allows:', allows)
console.log('warns:', warns)
