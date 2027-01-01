const e=5,a=3;async function n(s){try{return await chrome.runtime.sendMessage(s)}catch{return}}function t(s){chrome.runtime.sendMessage(s).catch(()=>{})}export{e as M,a,t as b,n as s};
