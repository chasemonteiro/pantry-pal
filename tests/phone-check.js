// Phone-screen check for Pantry Pal. Runs on every pull request (see .github/workflows/phone-check.yml)
// and locally with:  node tests/phone-check.js
// It opens the app at real iPhone sizes, visits every tab and the main sheets, and fails if:
//   - the page throws a JavaScript error
//   - the bottom tab bar is cut off or the page is wider than the screen
//   - the whole page can slide up, lifting the tab bar (Home Screen app, iOS reporting 100vh one status bar too tall)
//   - a sheet runs past the bottom of the screen
//   - a starter recipe has a High FODMAP ingredient, or one the guide doesn't know
// Screenshots are saved in tests/shots/ (uploaded with each run on GitHub).
// Note: Chromium can't copy iOS Home Screen quirks exactly (status bar style, iOS 26 viewport bugs),
// so a pass here catches most layout breaks, not all of them.
const {chromium,devices}=require('playwright');
const fs=require('fs'),path=require('path');
const ROOT=path.join(__dirname,'..'),OUT=path.join(__dirname,'shots');
fs.mkdirSync(OUT,{recursive:true});
// expose the app's internals for the checks (the app code lives inside a block, so its consts aren't global)
const src=fs.readFileSync(path.join(ROOT,'index.html'),'utf8');
const at=src.lastIndexOf('}\n</script>');
if(at<0)throw new Error('Could not find the end of the app script');
const TEST=path.join(ROOT,'.phone-check.html');
fs.writeFileSync(TEST,src.slice(0,at)+'window.__T={STARTER,parseIng,recipeFod,fodOf,isStaple,get S(){return S}};\n'+src.slice(at));
const PHONES=[['iPhone SE',devices['iPhone SE']],['iPhone 15',devices['iPhone 15']],['iPhone 15 Pro Max',devices['iPhone 15 Pro Max']]];
const fails=[];const fail=(where,msg)=>{fails.push(where+': '+msg);console.log('  FAIL '+msg)};
(async()=>{const b=await chromium.launch();
  for(const [name,dev] of PHONES)for(const scheme of name==='iPhone 15'?['light','dark']:['light']){
    const tag=name.replace(/ /g,'-')+(scheme==='dark'?'-dark':'');console.log(name+(scheme==='dark'?' (dark)':''));
    const c=await b.newContext({...dev,colorScheme:scheme});const p=await c.newPage();const errs=[];
    p.on('pageerror',e=>errs.push(e.message));p.on('console',m=>{if(m.type()==='error'&&!/Failed to load resource|net::|fonts\.g/.test(m.text()))errs.push(m.text())});
    await p.goto('file://'+TEST);await p.waitForTimeout(1200);
    const fit=async where=>{const r=await p.evaluate(()=>{const n=document.querySelector('nav').getBoundingClientRect();
      return{h:innerHeight,w:innerWidth,navB:Math.round(n.bottom),navT:Math.round(n.top),sw:document.documentElement.scrollWidth,
        wide:[...document.querySelectorAll('#view *')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.right>innerWidth+1&&!e.closest('.shelf,.hs,[style*="overflow"]')&&getComputedStyle(e.parentElement).overflowX==='visible'}).length}});
      if(r.navB>r.h+1)fail(tag+' '+where,`tab bar cut off (bottom ${r.navB} > screen ${r.h})`);
      if(r.sw>r.w+1)fail(tag+' '+where,`page is wider than the screen (${r.sw} > ${r.w})`)};
    for(const t of ['list','kitchen','home','recipes','fodmap']){
      await p.click(`nav button[data-tab="${t}"]`);await p.waitForTimeout(500);await fit(t);
      await p.screenshot({path:path.join(OUT,`${tag}-${t}.png`)})}
    // sheets: a recipe, then Settings
    const sheetFit=async what=>{await p.waitForTimeout(600);const r=await p.evaluate(()=>{const s=document.querySelector('#sheet .sheet');if(!s)return null;const q=s.getBoundingClientRect();return{b:Math.round(q.bottom),h:innerHeight}});
      if(!r)fail(tag+' '+what,'sheet did not open');else if(r.b>r.h+1)fail(tag+' '+what,`sheet runs past the bottom (${r.b} > ${r.h})`);
      await p.screenshot({path:path.join(OUT,`${tag}-${what}.png`)});await p.keyboard.press('Escape');await p.evaluate(()=>{const x=document.querySelector('[data-close]');if(x)x.click()});await p.waitForTimeout(400)};
    await p.click('nav button[data-tab="home"]');await p.waitForTimeout(400);
    const open=await p.$('text=Open recipe');if(open){await open.click();await sheetFit('recipe')}else fail(tag,'no Open recipe button on Home');
    // cooking mode: the Next button must be on screen
    if(open){await p.click('text=Open recipe');await p.waitForTimeout(600);await p.click('#cookR');await p.waitForTimeout(500);
      const r=await p.evaluate(()=>{const b=document.querySelector('#ckX');if(!b)return null;return{b:Math.round(b.getBoundingClientRect().bottom),h:innerHeight}});
      if(!r)fail(tag+' cooking','cooking mode did not open');else if(r.b>r.h+1)fail(tag+' cooking',`Next button is off screen (${r.b} > ${r.h})`);
      await p.screenshot({path:path.join(OUT,`${tag}-cooking.png`)});await p.click('#sheet [data-close]');await p.waitForTimeout(300)}
    await p.click('#gear').catch(()=>fail(tag,'no Settings button'));await sheetFit('settings');
    if(errs.length)fail(tag,'JavaScript errors: '+[...new Set(errs)].join(' | '));
    if(name==='iPhone 15'&&scheme==='light'){// FODMAP check of every starter recipe
      const bad=await p.evaluate(()=>{const T=window.__T,out=[];for(const r of T.STARTER){const serves=r[3];for(const line of r[4]){const x=T.parseIng(line);const f=T.recipeFod(x,serves);if(f.l==='high')out.push(r[2]+': '+line+' (High)');else if(f.l==='unk'&&!T.isStaple(x.name))out.push(r[2]+': '+line+' (not in the guide)')}}return out});
      bad.forEach(x=>fail('FODMAP','starter recipe ingredient needs a look: '+x))}
    await c.close()}
  // Home Screen app on iOS 26: 100vh is one status bar (59px) taller than the visible page. Copy that here, with a
  // solid (safe-area top 0) and a see-through (59) status bar, and make sure nothing leaves the page scrolled.
  for(const top of [0,59]){const tag='home-screen-app-top'+top;console.log(tag);
    const html=fs.readFileSync(TEST,'utf8'),rule='{html,body{height:100vh}body{height:100%}}';
    if(!html.includes(rule)){fail(tag,'the Home Screen height rule changed; update this check');break}
    const F=path.join(ROOT,'.phone-check-app.html');
    fs.writeFileSync(F,html.replace(/@media \(display-mode:standalone\),\(display-mode:fullscreen\)(?=\{html,body\{height:100vh)/,'@media all').replace(rule,'{html,body{height:calc(100vh + 59px)}body{height:100%}}').replace('padding-top:env(safe-area-inset-top)}\nbody','padding-top:'+top+'px}\nbody'));
    const c=await b.newContext(devices['iPhone 15']);const p=await c.newPage();
    try{await p.goto('file://'+F);await p.waitForTimeout(1400);
      for(const t of ['list','kitchen','home','recipes','fodmap']){
        await p.evaluate(()=>window.scrollTo(0,999));await p.waitForTimeout(80);
        await p.click(`nav button[data-tab="${t}"]`);await p.waitForTimeout(350);
        const r=await p.evaluate(()=>({y:scrollY,range:document.documentElement.scrollHeight-innerHeight,top:window.__fit.top}));
        if(r.top!==top)fail(tag+' '+t,`test setup: safe-area top is ${r.top}`);
        if(r.y)fail(tag+' '+t,`page is left scrolled by ${r.y}px, tab bar lifted`);
        if(!top&&r.range>1)fail(tag+' '+t,`page can slide by ${r.range}px`)}
    }finally{fs.unlinkSync(F)}
    await c.close()}
  await b.close();fs.unlinkSync(TEST);
  console.log(fails.length?`\n${fails.length} problem(s) found:\n- `+fails.join('\n- '):'\nAll phone checks passed.');process.exit(fails.length?1:0)})().catch(e=>{try{fs.unlinkSync(TEST)}catch(x){}console.error(e);process.exit(1)});
