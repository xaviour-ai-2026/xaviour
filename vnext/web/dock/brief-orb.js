/* Xaviour Living Dock prototype · the original Orbit engine, copied verbatim from ../xaviour-ios-calm/orb-engine.js (itself a
   verbatim port of vnext/web/orbit.js) so the assistant orb is the product's real orb. Moods: idle · listen · think · doubt · speak. */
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
