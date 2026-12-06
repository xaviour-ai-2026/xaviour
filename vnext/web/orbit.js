/* Orbit: Xaviour's presence on the canvas and the launcher for everything it does with you.
   The capsule at the bottom right holds the orb (the V5 Orbit engine, ported from apps/web/lib/orbit/engine.ts: one
   presence, one motion language) and the pencil. The orb opens a small anchored popover (closed by default, transient);
   the pencil opens Write directly. Ask Xaviour answers from the verified state (/api/vnext/ask); the composer shapes your
   own words for review (/api/vnext/compose), makes a real draft of what you reviewed (/api/vnext/compose/prepare) and
   sends it only on your final confirmation (/api/vnext/compose/send): the server binds that confirmation to the exact
   recipients, subject and body. Presentation only: every fact shown comes from the projection already on the page. */
const orbit={open:false,view:null,turns:[],busy:false,focusIndex:0,draft:null,review:null,receipt:null,returnFocus:null,compose:{to:'',intent:'',tone:'warm',about:'',recipients:[]},mention:{query:null,index:0},addOpen:false};
const ORB_SVG={ask:'<path d="M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3Z"/>',mail:'<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1Z"/>',follow:'<path d="M9 14l-4-4 4-4"/><path d="M5 10h9a5 5 0 0 1 5 5v3"/>',nudge:'<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2.5"/>',card:'<rect x="4" y="5" width="16" height="14" rx="3"/><path d="M8 10h8M8 14h5"/>'};
const oicon=n=>`<svg viewBox="0 0 24 24" aria-hidden="true">${ORB_SVG[n]}</svg>`;
const PEN='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1.2-4.2L16.8 4.2a2.05 2.05 0 0 1 2.9 2.9L8.2 18.8 4 20Z"/><path d="M14.5 6.5l3 3"/></svg>';

/* ───────── The Orbit engine (iOS Aura orb, verbatim port; types removed). Moods: idle · listen · think · doubt · speak ───────── */
const BL=['#5B7CFF','#9B6BFF','#64E8FF'];
const TARGET_ENERGY={idle:.12,listen:.34,think:.2,doubt:.16,speak:.55};
function makeOrb(canvas,opts={}){const g=canvas.getContext('2d');if(!g)throw new Error('Orbit: 2D canvas context unavailable.');
 let W=0,H=0,CX=0,CY=0,R=0,t=Math.random()*9,mood='idle',energy=0,tE=TARGET_ENERGY.idle,pulse=0,pulseS=0;
 const parts=Array.from({length:opts.particles??0},(_,i)=>({a:Math.random()*6.28,r:1+Math.random()*.9,sp:(.2+Math.random()*.8)*(Math.random()<.5?-1:1),x:0,y:0,tx:0,ty:0,s:1+Math.random()*2,h:i%3,g:false,j:Math.random()*10}));
 const inst={
  get mood(){return mood},
  size(w,h,rs,cs){const dp=Math.min(2,globalThis.devicePixelRatio||1);W=w;H=h;canvas.width=w*dp;canvas.height=h*dp;g.setTransform(dp,0,0,dp,0,0);CX=w/2;CY=h*(cs??.5);R=Math.min(w,h)*(rs??.3)},
  setMood(m){mood=m;tE=TARGET_ENERGY[m];parts.forEach(p=>{p.g=false})}, // no "?" glyph here: the canvas orb has no headroom for it
  hit(v=1){pulse=Math.max(pulse,v)},
  frame(){const c=g;t+=.016;energy+=(tE-energy)*.05;pulse*=.88;pulseS+=(pulse-pulseS)*.12;
   if(mood==='speak'&&Math.random()<.085)pulse=.8+Math.random()*.5;
   if(mood==='idle'&&Math.random()<.004)pulse=.5; // ambient sign of life
   c.clearRect(0,0,W,H);const ox=CX,oy=CY+Math.sin(t*.8)*(R*.03),pS=pulseS;
   c.save();c.translate(ox,oy);c.lineCap='round';const LC=['rgba(74,102,240,.55)','rgba(155,107,255,.3)','rgba(100,232,255,.22)'];
   if(mood==='think'){ // orbital processing: three sweeping arcs with comet heads, no jitter
    for(let j=0;j<3;j++){const rr=R*1.3+j*R*.1,dir=j%2?-1:1,st=t*(.9+j*.45)*dir+j*2.2,sp=(.9+.7*Math.sin(t*1.3+j*1.7))*1.57+.4;
     c.beginPath();c.arc(0,0,rr,st,st+sp*dir,dir<0);c.strokeStyle=LC[j];c.lineWidth=j?1.3:2;c.stroke();
     const ha=st+sp*dir;c.fillStyle=BL[j];c.beginPath();c.arc(Math.cos(ha)*rr,Math.sin(ha)*rr,j?2:2.8,0,6.29);c.fill()}}
   else{const amp=R*(.1+energy*.45)+pS*R*.34;
    for(let l=0;l<3;l++){c.beginPath();const lr=R*1.32+l*R*.08,la=amp*(1-l*.28),ph=l*1.1;
     for(let i=0;i<=120;i++){const a=(i/120)*6.283;let n;
      if(mood==='speak')n=(Math.sin(a*3+t*1.6+ph)*.45+Math.sin(a*5-t*2.1+ph)*.35+Math.sin(a*2+t*1.1)*.2)*(.35+pS*.9);
      else if(mood==='listen')n=Math.sin(a*8-t*5)*.5;
      else if(mood==='doubt')n=(Math.sin(i*.15+t*1.7)*.5+Math.sin(i*.31-t*2.3)*.3)*(.5+.5*Math.sin(a*1.5+t)*.4);
      else n=(Math.sin(i*.15+t*1.7)*.5+Math.sin(i*.31-t*2.3)*.3)*.6;
      const rr=lr+n*la;if(i)c.lineTo(Math.cos(a)*rr,Math.sin(a)*rr*.98);else c.moveTo(Math.cos(a)*rr,Math.sin(a)*rr*.98)}
     c.closePath();c.strokeStyle=LC[l];c.lineWidth=l?1:1.5;c.stroke()}}
   c.restore();
   // the body: squash-and-stretch sphere with drifting inner blooms
   c.save();c.translate(ox,oy);const sq=1+Math.sin(t*1.6)*.02+pS*.05;c.scale(sq,1/sq);
   const b=c.createRadialGradient(-R*.35,-R*.4,R*.1,0,0,R*1.05);b.addColorStop(0,'#3A3F66');b.addColorStop(.55,'#171A2E');b.addColorStop(1,'#0B0C18');
   c.fillStyle=b;c.beginPath();c.arc(0,0,R,0,6.29);c.fill();
   c.save();c.beginPath();c.arc(0,0,R,0,6.29);c.clip();c.globalCompositeOperation='screen';
   for(let k=0;k<3;k++){const bx=Math.cos(t*(.5+k*.23)+k*2.1)*R*.45,by=Math.sin(t*(.4+k*.31)+k)*R*.45,br=R*(.32+.12*Math.sin(t*1.3+k*2))*(1+pS*.45);
    const gr=c.createRadialGradient(bx,by,0,bx,by,br);gr.addColorStop(0,`${BL[k]}E6`);gr.addColorStop(1,`${BL[k]}00`);c.fillStyle=gr;c.beginPath();c.arc(bx,by,br,0,6.29);c.fill()}
   c.restore();
   const s2=c.createRadialGradient(-R*.3,-R*.45,0,-R*.3,-R*.45,R*.5);s2.addColorStop(0,'rgba(255,255,255,.35)');s2.addColorStop(1,'rgba(255,255,255,0)');
   c.fillStyle=s2;c.beginPath();c.arc(-R*.3,-R*.45,R*.5,0,6.29);c.fill();c.restore();
   // particles: free orbiters (think = tight, fast ring)
   for(const p of parts){const th=mood==='think';p.a+=p.sp*.008*(1+energy)*(th?3.2:1);
    const rr=th?R*(1.5+p.r*.18):R*(1.15+p.r*.5)+Math.sin(t*1.4+p.j)*R*.05+pS*R*.12;
    const gx=ox+Math.cos(p.a)*rr,gy=oy+Math.sin(p.a)*rr*.85;p.x+=(gx-p.x)*.1;p.y+=(gy-p.y)*.1;
    c.fillStyle=BL[p.h]+'66';c.beginPath();c.arc(p.x,p.y,p.s,0,6.29);c.fill()}}};
 inst.setMood('idle');return inst}
/* One orb, one loop. The loop stops in a hidden tab and never runs under reduced motion (one still frame instead). */
let orb=null,raf=null;
function tick(){if(orb)orb.frame();raf=!calm()&&document.visibilityState==='visible'?requestAnimationFrame(tick):null}
function startLoop(){if(!orb)return;if(calm()){orb.frame();return}if(raf===null&&document.visibilityState==='visible')raf=requestAnimationFrame(tick)}
document.addEventListener('visibilitychange',startLoop);
function mood(m){if(!orb||orb.mood===m)return;orb.setMood(m);if(calm())orb.frame()}
/* A bounded moment of a mood (an answer arriving), then back to what the state says. */
function flash(m,ms){mood(m);setTimeout(()=>{if(orb?.mood===m)renderOrbit()},ms)}

/* ───────── What Orbit offers: Ask, Write, and only the context that exists (someone awaited, an open card) ───────── */
function orbitItems(){const waiting=of('Waiting').filter(c=>c.waiting);const items=[{id:'ask',icon:'ask',label:'Ask Xaviour',hint:'A'},{id:'mail',icon:'mail',label:'New email',hint:'N'}];
 if(waiting.length){items.push({id:'follow',icon:'follow',label:`Follow up with ${firstName(waiting[0].waiting.on)}`,card:waiting[0].situationId});items.push({id:'nudge',icon:'nudge',label:'Nudge someone'})}
 const c=currentCard();if(c)items.push({id:'card',icon:'card',label:'About this card',card:c.situationId,divider:true});
 return items}
const firstName=a=>{const s=String(a).split('@')[0].split(/[._-]/)[0];return s?s.charAt(0).toUpperCase()+s.slice(1):a};
function currentCard(){return state.space==='Decide'?of('Decide')[state.deck.Decide]:state.space==='Now'?todayWork()[state.deck.Now]:null}
/* The capsule is built once (the canvas must survive canvas redraws); only the popover and the states are re-rendered. */
function mountOrbit(){const host=document.getElementById('orbit');if(!host||host.firstChild)return;
 host.innerHTML=`<div class="orbit-host"><div class="orbit-menu" role="menu" aria-label="Xaviour" hidden></div><div class="orbit-pill"><button class="orbit-btn" data-orbit="toggle" aria-haspopup="menu" aria-expanded="false" aria-label="Xaviour" title="Xaviour"><canvas class="orbit-canvas" aria-hidden="true"></canvas><span class="orbit-fallback" aria-hidden="true"></span></button><button class="orbit-pen" data-orbit="mail" aria-label="New email" title="New email">${PEN}</button></div></div>`;
 try{orb=makeOrb(host.querySelector('canvas'),{particles:12});orb.size(48,48,.27);host.querySelector('.orbit-btn').classList.add('drawn');stillFrame()}catch{orb=null}startLoop()}
/* One still frame of the same engine (no particles) becomes the brand mark, the card markers and the Ask header: the same
   object as the live Orbit, drawn once. If canvas is unavailable the CSS gradient stand-in stays. */
function stillFrame(){try{const c=document.createElement('canvas');const o=makeOrb(c,{particles:0});o.size(96,96,.3);o.frame();document.documentElement.style.setProperty('--orb-frame',`url(${c.toDataURL('image/png')})`)}catch{}}
/* One Orbit. The popover is transient: it closes on a choice, Escape, a click outside, a section change, any dialog,
   and never survives a redraw of the canvas on its own (the open flag is re-checked against where you are). The whole
   capsule yields while a dialog or the Ask/Write layer is open, and returns collapsed. */
function renderOrbit(){mountOrbit();const host=document.querySelector('.orbit-host');if(!host)return;
 if(orbit.open&&(state.space!==orbit.space||state.modal||orbit.view))orbit.open=false;orbit.space=state.space;
 const live=!!state.header&&(todayWork().length>0||of('Decide').length>0);
 host.className=`orbit-host${orbit.open?' open':''}${live?' live':''}${state.modal||orbit.view?' yield':''}`;
 const menu=host.querySelector('.orbit-menu');menu.hidden=!orbit.open;
 menu.innerHTML=orbit.open?orbitItems().map((it,i)=>`${it.divider?'<div class="orbit-rule" role="separator"></div>':''}<button class="orbit-item" role="menuitem" data-orbit="${it.id}" ${it.card?`data-card="${esc(it.card)}"`:''} tabindex="${i===orbit.focusIndex?0:-1}">${oicon(it.icon)}<span>${esc(it.label)}</span>${it.hint?`<kbd>${it.hint}</kbd>`:''}</button>`).join(''):'';
 const btn=host.querySelector('.orbit-btn');btn.setAttribute('aria-expanded',String(orbit.open));btn.setAttribute('aria-label',orbit.open?'Close Xaviour':'Xaviour');
 mood(orbit.busy?'think':orbit.open?'doubt':'idle')}
function openOrbit(on=true){orbit.open=on;orbit.focusIndex=0;orbit.space=state.space;renderOrbit();if(on){orb?.hit(1);requestAnimationFrame(()=>document.querySelector('.orbit-item')?.focus())}else document.querySelector('.orbit-btn')?.focus()}
/* ───────── The focused layer: Ask Xaviour and the composer ───────── */
function layer(title,body,cls=''){let el=document.getElementById('orbit-layer');if(!el){el=document.createElement('div');el.id='orbit-layer';document.body.appendChild(el)}
 el.innerHTML=`<div class="olayer" data-orbit="backdrop"><section class="osheet ${cls}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><header class="osheet-head"><span class="orbit-core small"></span><h2>${esc(title)}</h2><span class="osheet-ctx">${esc(state.space)}${orbit.ctxTitle?' · '+esc(orbit.ctxTitle):''}</span><button class="osheet-close" data-orbit="close" aria-label="Close">×</button></header>${body}</section></div>`;renderOrbit()}
function closeLayer(){orbit.view=null;orbit.open=false;orbit.turns=[];orbit.draft=null;orbit.review=null;orbit.receipt=null;orbit.addOpen=false;orbit.err=null;orbit.ctxTitle=null;const el=document.getElementById('orbit-layer');if(el)el.innerHTML='';renderOrbit();if(orbit.returnFocus?.isConnected)orbit.returnFocus.focus()}
const SUGGEST={Now:['What needs me now?','Anything important I missed?','Who haven’t I replied to?'],Decide:['What do I need to decide?','Why is this here?','Anything important I missed?'],Waiting:['What am I waiting on?','Who owes me a reply?','Draft a follow-up'],Handled:['What did you handle and why?','Anything important I missed?','What am I waiting on?']};
function askBody(){const turns=orbit.turns.map(t=>`<div class="oturn"><p class="oq">${esc(t.q)}</p>${t.a?`<div class="oa">${esc(t.a.text)}${t.a.cards.length?`<div class="ocards">${t.a.cards.map(c=>`<button class="ocard" data-orbit="open-card" data-card="${c.situationId}"><b>${esc(c.title)}</b><small>${esc(c.line)}</small></button>`).join('')}</div>`:''}${t.a.open?`<button class="obtn" data-orbit="open-card" data-card="${t.a.open.situationId}">Open and prepare the reply →</button>`:''}${t.a.limitation?`<p class="olimit">${esc(t.a.limitation)}</p>`:''}</div>`:`<div class="oa thinking"><span class="orbit-core small"></span>Xaviour is looking…</div>`}</div>`).join('');
 const sugg=(SUGGEST[state.space]||SUGGEST.Now).map(s=>`<button class="osugg" data-orbit="suggest">${esc(s)}</button>`).join('');
 return `<div class="oconv">${turns||`<div class="ohero"><p class="okicker">Your agent, across everything</p><h3>Your attention is free.<br>What shall I take care of?</h3><p class="ointro">Answers come from what Xaviour verified. Say “draft a reply to …” and the reply is prepared inside its card, never sent without you.</p></div>`}</div><div class="oask"><div class="osuggs">${sugg}</div><form class="oline" data-orbit="ask-form"><input id="orbit-q" autocomplete="off" maxlength="500" placeholder="Ask Xaviour…" aria-label="Ask Xaviour"><button class="obtn" type="submit" ${orbit.busy?'disabled':''}>Ask</button></form></div>`}
function openAsk(prefill){orbit.view='ask';orbit.returnFocus=document.activeElement;const c=currentCard();orbit.ctxTitle=c?c.title:null;orbit.ctxId=c?c.situationId:null;layer('Ask Xaviour',askBody(),'ask');const q=document.getElementById('orbit-q');if(q){if(prefill)q.value=prefill;q.focus()}}
async function askNow(question){if(!question||orbit.busy)return;orbit.busy=true;const t={q:question,a:null};orbit.turns.push(t);layer('Ask Xaviour',askBody(),'ask');
 const r=await api('POST','/api/vnext/ask',{question,space:state.space,...(orbit.ctxId?{situationId:orbit.ctxId}:{})});orbit.busy=false;
 t.a=r.status===200?r.body:{intent:'unknown',text:r.status===409?'Your mailbox is not connected right now.':'Xaviour could not answer just now. Try again in a moment.',cards:[],limitation:null};
 if(orbit.view!=='ask')return;layer('Ask Xaviour',askBody(),'ask');flash('speak',1400);const q=document.getElementById('orbit-q');if(q)q.focus();document.querySelector('.oconv')?.scrollTo({top:1e6})}
/* The composer: your words in, a subject and body out, for review. Sends are off: nothing leaves. */
function composeBody(){const c=orbit.compose,d=orbit.draft;
 if(orbit.receipt){const rc=orbit.receipt;return `<div class="ocompose"><div class="oreceipt" role="status"><b>Sent.</b> Gmail accepted it${rc.verified?' and the draft left your mailbox':''}. To ${esc((rc.to||[]).join(', '))} · “${esc(rc.subject)}” · ${esc(time(rc.sentAt))} UTC.<small>Receipt ${esc(rc.executionId||'')} · approved by you · it is in your Sent folder. A sent message cannot be recalled.</small></div><div class="oactions"><button class="obtn" data-orbit="close">Done</button><button class="obtn ghost" data-orbit="reshape">Write another</button></div></div>`}
 if(orbit.review){const v=orbit.review;return `<div class="ocompose oconfirm"><p class="ointro"><b>Confirm send.</b> This is exactly what leaves your mailbox, read back from the draft Xaviour made: nothing is sent until you confirm.</p><div class="orecipients">${v.to.map(r=>`<span class="ochip" title="${esc(r.address||'')}"><i>${esc(initialsOf(r.name))}</i>${esc(r.name)}${r.address&&r.address!==r.name?`<small>${esc(r.address)}</small>`:''}</span>`).join('')}</div><div class="ofield"><span>Subject</span><div class="oread">${esc(v.subject)}</div></div><div class="ofield"><span>Body</span><div class="oread obody">${esc(v.body)}</div></div><div class="oactions"><button class="obtn" data-orbit="confirm-send" ${orbit.busy?'disabled':''}>${orbit.busy?'Sending…':'Confirm send'}</button><button class="obtn ghost" data-orbit="back-edit" ${orbit.busy?'disabled':''}>Back to editing</button>${orbit.err?`<span class="olimit">${esc(orbit.err)}</span>`:''}</div><p class="olimit">Sent once, through Xaviour's action engine, as you. Edited after this screen? The send is refused and you review again.</p></div>`}
 if(d)return `<div class="ocompose"><p class="ointro">Shaped from your words. Edit anything; ${d.sendsEnabled?'then Send: you confirm once more before anything leaves.':'sends are not switched on for this account yet, so nothing can leave from here.'}</p><div class="orecipients">${(d.recipients&&d.recipients.length?d.recipients:c.recipients).map(r=>`<span class="ochip" title="${esc(r.address||'')}"><i>${esc(r.initials||initialsOf(r.name))}</i>${esc(r.name)}${r.address&&r.address!==r.name?`<small>${esc(r.address)}</small>`:''}</span>`).join('')}</div><label class="ofield"><span>Subject</span><input id="oc-subject" value="${esc(d.subject)}" maxlength="120"></label><label class="ofield"><span>Body</span><textarea id="oc-body" rows="10" maxlength="2000">${esc(d.body)}</textarea></label><div class="oactions">${d.sendsEnabled?`<button class="obtn" data-orbit="send" ${orbit.busy?'disabled':''}>${orbit.busy?'Preparing…':'Send'}</button>`:`<button class="obtn" data-orbit="copy">Copy to clipboard</button>`}<button class="obtn ghost" data-orbit="reshape">Start over</button>${orbit.err?`<span class="olimit">${esc(orbit.err)}</span>`:d.sendsEnabled?'':`<span class="olimit">Sending from Xaviour is enabled per beta account.</span>`}</div></div>`;
 const chips=c.recipients.map((r,i)=>`<span class="ochip"><i>${esc(r.initials)}</i>${esc(r.name)}<button type="button" data-orbit="unpick" data-i="${i}" aria-label="Remove ${esc(r.name)}">×</button></span>`).join('');
 return `<div class="ocompose"><p class="ointro">Say what you want to convey and <b>@name</b> who it is for. Xaviour shapes it into an email you review; nothing is sent without you.</p><div class="ocanvas"><textarea id="oc-intent" rows="5" maxlength="2000" placeholder="e.g. @Jonas could we move Thursday's demo to 3pm? I can bring the figures." aria-label="What do you want to say, and to whom">${esc(c.intent)}</textarea>${mentionMenu()}</div><div class="orecipients" aria-live="polite">${chips||'<span class="olimit">No one yet: type @ and a name, or type an address.</span>'}${orbit.addOpen?`<span class="oadd"><input id="oc-add" type="email" placeholder="name@domain.com" aria-label="Recipient address" maxlength="200"><button type="button" class="osugg" data-orbit="add-recipient">Add</button><button type="button" class="osugg" data-orbit="add-cancel" aria-label="Cancel">×</button></span>`:`<button type="button" class="osugg oaddbtn" data-orbit="add-open">+ Add recipient</button>`}</div><div class="otones" role="radiogroup" aria-label="Tone">${['warm','direct','formal'].map(t=>`<button class="osugg${c.tone===t?' on':''}" role="radio" aria-checked="${c.tone===t}" data-orbit="tone" data-tone="${t}">${t}</button>`).join('')}</div>${c.about?`<p class="olimit">Continues: ${esc(c.about)}</p>`:''}<div class="oactions"><button class="obtn" data-orbit="shape" ${orbit.busy||!c.recipients.length?'disabled':''}>${orbit.busy?'Shaping…':'Shape with Xaviour'}</button>${orbit.err?`<span class="olimit">${esc(orbit.err)}</span>`:''}</div></div>`}
/* ───────── @people: the picker lists people Xaviour already knows (the cards' parties), plus any address you type. ───────── */
const MENTION_RE=/(^|\s)@([\w.\-+@]*)$/,EMAIL_RE=/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const initialsOf=n=>n.split(/[\s@._-]+/).filter(Boolean).map(w=>w[0]).slice(0,2).join('').toUpperCase()||'@';
/* People Xaviour knows: each carries the card's opaque party reference; the server resolves it to the real address. People
   without a reference (an address shown as a display) are offered as explicit addresses only when they are one. */
function knownPeople(){const seen=new Map();const add=(name,label,initials,ref)=>{const k=String(name).toLowerCase();if(seen.has(k))return;const p={name,label,initials:initials||initialsOf(name)};if(ref)p.ref=ref;else if(EMAIL_RE.test(name))p.address=name.toLowerCase();else return;seen.set(k,p)};
 for(const c of state.cards)if(c.party.kind==='person')add(c.party.display,c.relationshipLabel||'',c.party.initials,c.party.ref);
 for(const c of state.cards)if(c.waiting?.on)add(c.waiting.on,'Waiting on them',null,c.waiting.ref);return [...seen.values()]}
function mentionItems(){const q=orbit.mention.query;if(q===null)return [];const s=q.toLowerCase(),chosen=new Set(orbit.compose.recipients.map(r=>r.name.toLowerCase()));const out=[];
 for(const p of knownPeople()){if(chosen.has(p.name.toLowerCase()))continue;if(s&&!p.name.toLowerCase().includes(s)&&!p.label.toLowerCase().includes(s))continue;out.push(p);if(out.length===6)break}
 if(EMAIL_RE.test(q)&&!chosen.has(q.toLowerCase()))out.push({name:q,label:'Not known to Xaviour yet',initials:'@',address:q.toLowerCase()});
 else if(s&&!out.length)out.push({name:'Add recipient',label:`No one called “${q}” is known to Xaviour: type their address`,initials:'+',add:true});return out}
function mentionMenu(){const items=mentionItems();if(!items.length)return '';return `<div class="omention" role="listbox" aria-label="Who is it for">${items.map((p,i)=>`<div role="option" aria-selected="${i===orbit.mention.index}" class="${i===orbit.mention.index?'on':''}" data-orbit="pick" data-i="${i}"><i>${esc(p.initials)}</i><span><b>${esc(p.name)}</b><small>${esc(p.label)}</small></span></div>`).join('')}</div>`}
/* The trailing "@token" at the caret is the only place a mention lives; picking swaps it for @FirstName and adds a chip. */
function trackMention(ta){const head=ta.value.slice(0,ta.selectionStart);const m=MENTION_RE.exec(head);orbit.mention.query=m?m[2]:null;orbit.mention.index=0;const host=document.querySelector('.ocanvas');if(!host)return;host.querySelector('.omention')?.remove();host.insertAdjacentHTML('beforeend',mentionMenu())}
function trackMentionKeepIndex(){const host=document.querySelector('.ocanvas');if(!host)return;host.querySelector('.omention')?.remove();host.insertAdjacentHTML('beforeend',mentionMenu())}
function pickMention(i){const items=mentionItems(),p=items[i];const ta=document.getElementById('oc-intent');if(!p||!ta)return;if(p.add){const at0=ta.selectionStart;orbit.compose.intent=ta.value.slice(0,at0).replace(MENTION_RE,'$1')+ta.value.slice(at0);orbit.mention.query=null;openAdd();return}const at=ta.selectionStart,head=ta.value.slice(0,at).replace(MENTION_RE,(_m,sp)=>`${sp}@${p.name.split(/\s+/)[0]} `),tail=ta.value.slice(at);
 orbit.compose.intent=head+tail;if(!orbit.compose.recipients.some(r=>r.name.toLowerCase()===p.name.toLowerCase()))orbit.compose.recipients.push(p);orbit.mention.query=null;layer(orbit.compose.title||'New email',composeBody(),'compose');const t2=document.getElementById('oc-intent');if(t2){t2.focus();t2.setSelectionRange(head.length,head.length)}}
function openCompose(prefill={}){orbit.view='compose';orbit.returnFocus=document.activeElement;orbit.draft=null;orbit.review=null;orbit.receipt=null;orbit.addOpen=false;orbit.err=null;orbit.mention={query:null,index:0};const to=prefill.to?[{name:prefill.to,label:prefill.about?'From the card':'',initials:initialsOf(prefill.to),...(prefill.ref?{ref:prefill.ref}:EMAIL_RE.test(prefill.to)?{address:prefill.to.toLowerCase()}:{})}]:[];orbit.compose={to:'',intent:'',tone:'warm',about:'',...prefill,recipients:to,title:prefill.title||'New email'};orbit.ctxTitle=prefill.about||null;layer(orbit.compose.title,composeBody(),'compose');const ta=document.getElementById('oc-intent');if(ta){ta.focus();ta.setSelectionRange(ta.value.length,ta.value.length)}}
/* An address typed without @: added as the same chip (lower-cased, de-duplicated), from the add row or from the text itself. */
function addRecipient(addr){const a=String(addr||'').trim().toLowerCase();if(!EMAIL_RE.test(a)){orbit.err='That is not a complete address (name@domain.com).';layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-add')?.focus();return false}
 if(!orbit.compose.recipients.some(r=>(r.address||r.name).toLowerCase()===a))orbit.compose.recipients.push({name:a,label:'Not known to Xaviour yet',initials:'@',address:a});orbit.addOpen=false;orbit.err=null;layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-intent')?.focus();return true}
function openAdd(){orbit.addOpen=true;orbit.err=null;layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-add')?.focus()}
/* Bare addresses in your words ("alex@domain.com could we…") become chips and leave the text, so the model never sees an address. */
function harvestAddresses(text){return text.replace(/(^|\s)@?([^\s@]+@[^\s@]+\.[^\s@]{2,})(?=\s|$|[,;])/g,(m,sp,a)=>{const addr=a.replace(/[.,;:]+$/,'');if(!EMAIL_RE.test(addr))return m;if(!orbit.compose.recipients.some(r=>(r.address||r.name).toLowerCase()===addr.toLowerCase()))orbit.compose.recipients.push({name:addr.toLowerCase(),label:'Not known to Xaviour yet',initials:'@',address:addr.toLowerCase()});return sp})}
const COMPOSE_ERR={no_model:'The model is not available right now; your words are kept here.',model_unavailable:'The model is not connected in this build; your words are kept here.',budget:'Today’s model budget is used up. Your words are kept here.',unsafe_output:'Xaviour could not shape that safely (it would have added links, numbers or names). Try again or edit your words.',failed:'The model did not answer in time. Try again.',invalid_request:'Write a few words first.'};
async function shape(){const c=orbit.compose;c.intent=harvestAddresses(document.getElementById('oc-intent')?.value||'');c.to=c.recipients.map(r=>r.name).join(', ');c.intent=c.intent.replace(/(^|\s)@(\S+)/g,'$1$2').trim();if(!c.intent){orbit.err=COMPOSE_ERR.invalid_request;layer(c.title,composeBody(),'compose');return}if(!c.recipients.length){orbit.err='Say who it is for: type @ and a name.';layer(c.title,composeBody(),'compose');return}
 const unresolved=c.recipients.filter(r=>!r.ref&&!r.address);if(unresolved.length){orbit.err=`Xaviour does not know an address for ${unresolved[0].name}. Type their address with @.`;layer(c.title,composeBody(),'compose');return}
 orbit.busy=true;orbit.err=null;layer(c.title,composeBody(),'compose');const payload={to:c.to,intent:c.intent,tone:c.tone,about:c.about||undefined,recipients:c.recipients.map(r=>r.ref?{ref:r.ref}:{address:r.address})};
 let r=await api('POST','/api/vnext/compose',payload);if(r.status===502||r.status===503||r.status===0){await new Promise(res=>setTimeout(res,1500));r=await api('POST','/api/vnext/compose',payload)}orbit.busy=false;if(orbit.view!=='compose')return;
 if(r.status===200){orbit.draft=r.body.draft;orbit.draft.sendsEnabled=!!r.body.sendsEnabled;orbit.draft.recipients=r.body.recipients||[]}else orbit.err=COMPOSE_ERR[r.body?.error]||(r.status===409?'Your mailbox is not connected right now.':r.status===0?'Xaviour could not be reached. Try again.':`Xaviour could not shape that just now (status ${r.status}${r.body?.error?' · '+r.body.error:''}). Try again.`);
 layer(c.title,composeBody(),'compose');if(orbit.draft)flash('speak',1400);(document.getElementById(orbit.draft?'oc-subject':'oc-intent'))?.focus()}
/* Send: the reviewed subject/body become a real Gmail draft (server-side, through the engine); the server reads it back for one final confirmation. */
const SEND_ERR={SENDS_DISABLED:'Sending is not switched on for this account.',RECIPIENT:'One recipient is not known to Xaviour any more. Start over.',RECIPIENT_ADDRESS_UNKNOWN:'Xaviour has no address for one recipient. Add their address.',MARKUP:'Plain text only: remove the markup.',STALE_CONTENT:'What you confirmed is not what is in the draft. Review again.',STALE_REVISION:'The draft changed after you reviewed it. Review again.',STALE_RESOURCE:'The draft changed after you reviewed it. Review again.',INVALID_RESOURCE:'That draft is no longer in your mailbox: if you already sent it, it is in Sent.',CONFIRMATION_REQUIRED:'Confirmation was not accepted. Try again.',EXECUTION_OUTCOME_UNKNOWN:'Gmail did not confirm. Check your Sent folder before trying again; nothing is retried automatically.'};
function sendErr(r){const code=r.body?.reasons?.[0];return SEND_ERR[code]||(r.status===409&&r.body?.reconnectRequired?'Your mailbox is not connected right now.':r.status===0?'Xaviour could not be reached. Try again.':`Could not send (status ${r.status}${code?' · '+code:''}).`)}
async function prepareSendUI(){const c=orbit.compose,d=orbit.draft;if(!d||orbit.busy)return;const subject=(document.getElementById('oc-subject')?.value||'').trim(),body=(document.getElementById('oc-body')?.value||'').trim();d.subject=subject;d.body=body;
 if(!subject||!body){orbit.err='A subject and a body are needed.';layer(c.title,composeBody(),'compose');return}
 orbit.busy=true;orbit.err=null;layer(c.title,composeBody(),'compose');mood('think');
 const r=await api('POST','/api/vnext/compose/prepare',{recipients:c.recipients.map(x=>x.ref?{ref:x.ref}:{address:x.address}),subject,body});orbit.busy=false;if(orbit.view!=='compose')return;
 if(r.status===200){orbit.review=r.body.review;orbit.review.sendsEnabled=!!r.body.sendsEnabled;flash('doubt',1200)}else orbit.err=sendErr(r);
 layer(c.title,composeBody(),'compose');(document.querySelector('[data-orbit="confirm-send"]')||document.getElementById('oc-subject'))?.focus()}
async function confirmSendUI(){const v=orbit.review;if(!v||orbit.busy)return;orbit.busy=true;orbit.err=null;layer(orbit.compose.title,composeBody(),'compose');mood('think');
 const r=await api('POST','/api/vnext/compose/send',{draftProposalId:v.draftProposalId,draftId:v.draftId,revision:v.revision,contentHash:v.contentHash});orbit.busy=false;if(orbit.view!=='compose')return;
 if(r.status===200&&r.body?.result?.ok){orbit.receipt={...r.body.receipt,verified:!!r.body.result.verified};orbit.review=null;orbit.draft=null;orbit.compose.sentOnce=true;notify('Sent. Gmail accepted it.');flash('speak',1600)}
 else if(r.status===202){orbit.receipt=null;orbit.err=SEND_ERR.EXECUTION_OUTCOME_UNKNOWN}else orbit.err=sendErr(r);
 layer(orbit.compose.title,composeBody(),'compose');(document.querySelector('[data-orbit="close"]')||document.querySelector('[data-orbit="back-edit"]'))?.focus()}
function followUp(id,nudge){const c=byId(id);if(!c||!c.waiting)return;const who=c.waiting.on,since=day(c.waiting.since);openCompose({to:who,ref:c.waiting.ref||c.party.ref,about:c.title,title:nudge?'Nudge':'Follow up',intent:nudge?`A short, kind nudge about ${c.waiting.owed.toLowerCase()} — no pressure, just checking it did not slip.`:`Follow up on ${c.waiting.owed.toLowerCase()}, which I asked about on ${since}. Ask if they need anything from me to move it along.`})}
/* ───────── Events ───────── */
document.addEventListener('click',e=>{const b=e.target.closest('[data-orbit]');if(!b)return;const a=b.dataset.orbit;
 switch(a){case 'toggle':openOrbit(!orbit.open);break;
  case 'ask':openOrbit(false);openAsk();break;
  case 'mail':openOrbit(false);openCompose();break;
  case 'follow':openOrbit(false);if(b.dataset.card)followUp(b.dataset.card,false);else{const w=of('Waiting').filter(c=>c.waiting)[0];if(w)followUp(w.situationId,false)}break;
  case 'nudge':{openOrbit(false);const w=of('Waiting').filter(c=>c.waiting);if(w.length===1)followUp(w[0].situationId,true);else{openAsk();orbit.turns.push({q:'Nudge someone',a:{intent:'waiting',text:'Who should Xaviour nudge? Pick one; a short, kind reminder is shaped for your review.',cards:w.map(c=>({situationId:c.situationId,title:c.title,line:`${c.waiting.on} · ${c.waiting.owed}`})),nudge:true}});layer('Ask Xaviour',askBody(),'ask');document.querySelectorAll('.ocard').forEach(x=>x.dataset.orbit='nudge-card')}break}
  case 'nudge-card':followUp(b.dataset.card,true);break;
  case 'card':{openOrbit(false);const c=byId(b.dataset.card);if(!c)break;openAsk();orbit.ctxTitle=c.title;orbit.ctxId=c.situationId;askNow('Why is this here?');break}
  case 'open-card':closeLayer();if(b.dataset.card)openDetail(b.dataset.card);break;
  case 'suggest':{const q=b.textContent.trim();if(/^draft a follow-up$/i.test(q)){const w=of('Waiting').filter(c=>c.waiting)[0];if(w){closeLayer();followUp(w.situationId,false);break}}askNow(q);break}
  case 'tone':orbit.compose.tone=b.dataset.tone;orbit.compose.intent=document.getElementById('oc-intent')?.value||orbit.compose.intent;layer(orbit.compose.title,composeBody(),'compose');break;
  case 'pick':orbit.compose.intent=document.getElementById('oc-intent')?.value||orbit.compose.intent;pickMention(Number(b.dataset.i));break;
  case 'unpick':orbit.compose.intent=document.getElementById('oc-intent')?.value||orbit.compose.intent;orbit.compose.recipients.splice(Number(b.dataset.i),1);layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-intent')?.focus();break;
  case 'shape':shape();break;
  case 'reshape':orbit.draft=null;orbit.review=null;orbit.receipt=null;orbit.err=null;if(orbit.compose.sentOnce){orbit.compose.recipients=[];orbit.compose.intent='';orbit.compose.sentOnce=false}layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-intent')?.focus();break;
  case 'send':prepareSendUI();break;
  case 'confirm-send':confirmSendUI();break;
  case 'back-edit':orbit.review=null;orbit.err=null;layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-subject')?.focus();break;
  case 'add-open':orbit.compose.intent=document.getElementById('oc-intent')?.value||orbit.compose.intent;openAdd();break;
  case 'add-recipient':orbit.compose.intent=document.getElementById('oc-intent')?.value||orbit.compose.intent;addRecipient(document.getElementById('oc-add')?.value);break;
  case 'add-cancel':orbit.addOpen=false;orbit.err=null;layer(orbit.compose.title,composeBody(),'compose');document.getElementById('oc-intent')?.focus();break;
  case 'copy':{const s=document.getElementById('oc-subject')?.value||'',bd=document.getElementById('oc-body')?.value||'';navigator.clipboard?.writeText(`Subject: ${s}\n\n${bd}`).then(()=>notify('Copied. Paste it into your mail client.'),()=>notify('Could not copy here.'));break}
  case 'close':closeLayer();break;
  case 'backdrop':if(e.target===b)closeLayer();break}});
document.addEventListener('submit',e=>{const f=e.target.closest('[data-orbit="ask-form"]');if(!f)return;e.preventDefault();const q=document.getElementById('orbit-q');askNow(q?.value.trim());if(q)q.value=''});
/* Typing to Xaviour: the orb listens. */
document.addEventListener('input',e=>{if(e.target.id==='orbit-q'||e.target.id==='oc-intent')if(!orbit.busy)mood(e.target.value?'listen':'idle');if(e.target.id==='oc-intent'){const ta=e.target;if(/\s$/.test(ta.value.slice(0,ta.selectionStart))){const before=orbit.compose.recipients.length,next=harvestAddresses(ta.value);if(orbit.compose.recipients.length!==before){orbit.compose.intent=next;orbit.mention.query=null;layer(orbit.compose.title,composeBody(),'compose');const t2=document.getElementById('oc-intent');if(t2){t2.focus();t2.setSelectionRange(next.length,next.length)}return}}orbit.compose.intent=ta.value;trackMention(ta)}});
document.addEventListener('keydown',e=>{if(e.target.id==='oc-add'&&e.key==='Enter'){e.preventDefault();addRecipient(e.target.value)}});
document.addEventListener('click',e=>{if(e.target.id==='oc-intent')trackMention(e.target)});
document.addEventListener('keydown',e=>{
 if(orbit.open){const items=[...document.querySelectorAll('.orbit-item:not([disabled])')];const i=items.indexOf(document.activeElement);
  if(e.key==='Escape'){e.preventDefault();openOrbit(false);return}
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();const n=(i+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;items[n]?.focus();return}
  if(e.key==='Home'){items[0]?.focus();return}if(e.key==='End'){items.at(-1)?.focus();return}
  if(!e.metaKey&&!e.ctrlKey&&!e.altKey){const k=e.key.toLowerCase();if(k==='a'){e.preventDefault();openOrbit(false);openAsk()}else if(k==='n'){e.preventDefault();openOrbit(false);openCompose()}}
  if(e.key==='Tab')openOrbit(false);return}
 if(orbit.view==='compose'&&orbit.mention.query!==null&&document.activeElement?.id==='oc-intent'){const n=mentionItems().length;if(n){if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();orbit.mention.index=(orbit.mention.index+(e.key==='ArrowDown'?1:-1)+n)%n;trackMentionKeepIndex();return}if(e.key==='Enter'||e.key==='Tab'){e.preventDefault();pickMention(orbit.mention.index);return}if(e.key==='Escape'){e.preventDefault();orbit.mention.query=null;document.querySelector('.omention')?.remove();return}}}
 if(orbit.view){if(e.key==='Escape'){e.preventDefault();closeLayer();return}
  if(e.key==='Tab'){const f=[...document.querySelectorAll('#orbit-layer button,#orbit-layer input,#orbit-layer textarea')].filter(x=>!x.disabled),a=f[0],z=f.at(-1);if(e.shiftKey&&document.activeElement===a){e.preventDefault();z.focus()}else if(!e.shiftKey&&document.activeElement===z){e.preventDefault();a.focus()}}}
},true);
/* One Xaviour control: a click anywhere outside the capsule closes the popover. */
document.addEventListener('click',e=>{if(orbit.open&&!e.target.closest('.orbit-host'))openOrbit(false)},true);
/* The canvas re-renders itself on every change; the orb follows (app.js ran first, so wrap its render and draw once now).
   Dialogs open and close without a canvas render, so the overlay is watched too: the capsule yields while one is open. */
const renderCanvas=render;render=function(){renderCanvas();renderOrbit()};const renderRailBase=renderRail;renderRail=function(){renderRailBase();renderOrbit()};
new MutationObserver(()=>renderOrbit()).observe(document.getElementById('overlay'),{childList:true});renderOrbit();
