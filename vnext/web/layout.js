'use strict';
/* Canvas personalisation, local to this browser. The user may move, hide and compact the SUPPORTING widgets of each
   space, and enter a Quiet View. The attention surface is deliberately not listed here, so it can never be moved,
   hidden or compacted: the Now and Decide decks, "Worth knowing" (it keeps the canvas off CLEAR), the Decide note on
   Today, and Live Now. A layout is presentation only: it never changes what the projection says. It is stored per user
   (here: per local dataset) under a versioned key; unknown ids are dropped and new widgets join at the end. */
const WIDGETS={
 Now:[['calendar','Your day'],['people','In your circle'],['waiting','Waiting'],['quiet','Handled']],
 Decide:[['order','In order'],['held','Held for later'],['recent','Recent decisions']],
 Waiting:[['other','With someone else'],['xaviour','Xaviour will bring back'],['none','Keeping an eye on']],
 Handled:[['summary','Handled'],['categories','Outcomes'],['tidy','Tidy your inbox'],['everything','Everything, by sender']]};
/* The detailed Handled list starts hidden: Handled leads with the outcome, the list sits behind "See everything". */
/* Phase 3K.5: Now opens calm: heading, Live Now, Xaviour's judgment, Worth knowing and the decision note. Every supporting
   widget (day, circle, waiting, handled note) is hidden until the user asks for it in Arrange; nothing is lost. */
const LAYOUT_DEFAULTS={Now:{hidden:['calendar','people','waiting','quiet'],compact:[]},Decide:{hidden:[],compact:[]},Waiting:{hidden:[],compact:[]},Handled:{hidden:['everything'],compact:[]}};
const LAYOUT_VERSION=4; // Phase 3K.5 calm defaults (v2: Today→Now, Tidy→Handled); earlier saved layouts are keyed by version and simply unused
const layout={};
let layoutKey=`xaviour.vnext.canvas.v${LAYOUT_VERSION}:local`;

function freshLayout(space){return {order:WIDGETS[space].map(w=>w[0]),hidden:[...LAYOUT_DEFAULTS[space].hidden],compact:[...LAYOUT_DEFAULTS[space].compact]}}
/* Storage can be missing or blocked (private window, cleared data): the default layout is always a valid answer. */
function loadLayout(user){
 layoutReady=true;layoutKey=`xaviour.vnext.canvas.v${LAYOUT_VERSION}:${user}`;
 let saved={};try{saved=JSON.parse(localStorage.getItem(layoutKey)||'{}')||{}}catch{saved={}}
 for(const space of Object.keys(WIDGETS)){
  const known=WIDGETS[space].map(w=>w[0]),v=saved[space]||{},keep=a=>Array.isArray(a)?[...new Set(a.filter(x=>known.includes(x)))]:null;
  const order=keep(v.order)||[];for(const k of known)if(!order.includes(k))order.push(k);
  layout[space]={order,hidden:keep(v.hidden)??[...LAYOUT_DEFAULTS[space].hidden],compact:keep(v.compact)??[...LAYOUT_DEFAULTS[space].compact]}}}
function saveLayout(){if(!layoutReady)return;try{localStorage.setItem(layoutKey,JSON.stringify(layout))}catch{}}
const widgetName=(space,id)=>WIDGETS[space].find(w=>w[0]===id)?.[1]||id;
const isHidden=(space,id)=>layout[space].hidden.includes(id);
const isCompact=(space,id)=>layout[space].compact.includes(id);
/* The nearest visible neighbour in a direction: arrows step over hidden widgets, so every click visibly moves something. */
function neighbour(space,id,dir){const o=layout[space].order;for(let j=o.indexOf(id)+dir;j>=0&&j<o.length;j+=dir)if(!isHidden(space,o[j]))return j;return -1}
function moveWidget(space,id,dir){const o=layout[space].order,i=o.indexOf(id),j=neighbour(space,id,dir);if(i<0||j<0)return;[o[i],o[j]]=[o[j],o[i]];saveLayout()}
/* Dropped onto another widget: it takes that widget's place, landing after it when dragged forward, before it otherwise. */
function placeAt(space,id,target){const o=layout[space].order,from=o.indexOf(id),to=o.indexOf(target);if(id===target||from<0||to<0)return;o.splice(from,1);o.splice(o.indexOf(target)+(from<to?1:0),0,id);saveLayout()}
function toggleIn(space,list,id){const a=layout[space][list];layout[space][list]=a.includes(id)?a.filter(x=>x!==id):[...a,id];saveLayout()}
function restoreLayout(space){layout[space]=freshLayout(space);saveLayout()}
/* Nothing is read or saved until the user (dataset) is known: see app.js, which calls loadLayout first. */
for(const space of Object.keys(WIDGETS))layout[space]=freshLayout(space);
let layoutReady=false;
