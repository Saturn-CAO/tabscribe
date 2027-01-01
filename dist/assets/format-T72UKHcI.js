function $(n){const t=Math.max(0,Math.floor(Number.isFinite(n)?n:0)),e=Math.floor(t/3600),r=Math.floor(t%3600/60),a=t%60,o=String(r).padStart(2,"0"),i=String(a).padStart(2,"0");return e>0?`${e}:${o}:${i}`:`${o}:${i}`}function c(n){return n.map(t=>typeof t=="string"?{text:t}:t).filter(t=>(t.text??"").trim().length>0)}function u(n,t){return!t||typeof n.t0!="number"?n.text:`[${$(n.t0)}] ${n.text}`}function m(n,t=!1){return c(n).map(e=>u(e,t)).join(`

`)+`
`}function d(n,t,e=!1){const r=c(n).map(f=>u(f,e)).join(`

`),a=[];t.source&&a.push(`来源：${t.source}`),a.push(`日期：${t.date}`);const o=`# ${t.title||"转写"}`,i=a.length?`

> ${a.join(`  
> `)}`:"";return`${o}${i}

${r}
`}const p=/[\\/:*?"<>|\u0000-\u001f]/g;function s(n){return n.replace(p," ").replace(/\s+/g," ").replace(/[. ]+$/g,"").trim()}function l(n=new Date){const t=n.getFullYear(),e=String(n.getMonth()+1).padStart(2,"0"),r=String(n.getDate()).padStart(2,"0");return`${t}-${e}-${r}`}function g(n,t,e=l()){const r=s(t||"未命名").slice(0,60)||"未命名",a=(n||"转写-{title}-{date}").replace(/\{title\}/g,r).replace(/\{date\}/g,e);return s(a).slice(0,120)||`转写-${r}-${e}`}function h(n,t,e,r=l()){return`${g(n,t,r)}.${e}`}function S(n,t){const e=(n||"").replace(/\\/g,"/").split("/").map(r=>s(r)).filter(Boolean).join("/");return e?`${e}/${t}`:t}export{h as a,g as b,m as c,d,$ as f,S as j,l as t};
