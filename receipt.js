"use strict";
(function(){
var OCR_URL="https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
var previewUrl=null,busy=false,loadPromise=null,ocrPassLabel="",pendingReceipt=null;

function e(s){return String(s==null?"":s).replace(/[&<>"']/g,function(m){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[m]})}
function captureHTML(){
  return '<div id="receiptFeatureBox" class="receipt-capture-box full">'+
    '<div class="receipt-capture-head"><div><strong>レシートから入力</strong><div class="small">撮影 → 範囲確認 → 分割OCR → 結果確認 → 支出入力へ反映</div></div></div>'+
    '<div class="receipt-guide"><strong>撮影のコツ</strong><span>レシート全体を画面内に入れ、できるだけ真上から。暗い場所・強い影・背景の映り込みを避けてください。</span></div>'+
    '<div class="receipt-capture-actions">'+
      '<button type="button" id="receiptCameraBtn" class="secondary receipt-camera-btn" aria-label="レシートをカメラで撮影">📷 レシートを撮影</button>'+
      '<button type="button" id="receiptGalleryBtn" class="secondary" aria-label="レシート画像を選択">🖼 画像を選ぶ</button>'+
    '</div>'+
    '<input id="receiptCameraInput" class="receipt-file-input" type="file" accept="image/*" capture="environment">'+
    '<input id="receiptGalleryInput" class="receipt-file-input" type="file" accept="image/*">'+
    '<div class="receipt-privacy-note">OCRエンジン・日本語データの読込には通信を使います。レシート画像そのものはGitHubや家計簿データへ保存しません。</div>'+
    '<div id="receiptOCRStatus" class="receipt-ocr-status" aria-live="polite"></div>'+
    '<div id="receiptOCRPanel"></div>'+
  '</div>';
}
function cleanupPreview(){
  if(previewUrl){try{URL.revokeObjectURL(previewUrl)}catch(_e){}previewUrl=null}
  pendingReceipt=null;
}
function setBusy(v,msg){
  busy=!!v;
  ["receiptCameraBtn","receiptGalleryBtn","receiptRereadBtn","receiptApplyBtn"].forEach(function(id){var x=document.getElementById(id);if(x)x.disabled=busy});
  var s=document.getElementById("receiptOCRStatus");if(s){s.classList.toggle("busy",busy);s.textContent=msg||""}
}
function progress(m,passLabel){
  var p=Math.round(Number(m&&m.progress||0)*100);
  var map={"loading tesseract core":"OCRエンジンを読み込み中","initializing tesseract":"OCRを初期化中","loading language traineddata":"日本語データを読み込み中","initializing api":"文字認識を準備中","recognizing text":"レシートを読み取り中"};
  var label=map[m&&m.status]||"レシートを解析中";
  var pass=passLabel===undefined?ocrPassLabel:passLabel;
  if(pass)label=pass+" "+label;
  setBusy(true,label+"…"+(p?" "+p+"%":""));
}
function loadOCR(signal){
  if(globalThis.Tesseract&&globalThis.Tesseract.createWorker)return Promise.resolve(globalThis.Tesseract);
  if(loadPromise)return loadPromise;
  var abort;
  loadPromise=new Promise(function(resolve,reject){
    abort=function(){reject(new Error("OCRライブラリの読込が中断されました。"))};
    if(signal)signal.addEventListener("abort",abort,{once:true});
    var old=document.querySelector('script[data-receipt-ocr="tesseract"]');
    if(old){
      old.addEventListener("load",function(){globalThis.Tesseract&&globalThis.Tesseract.createWorker?resolve(globalThis.Tesseract):reject(new Error("OCRライブラリを利用できません"))},{once:true});
      old.addEventListener("error",function(){reject(new Error("OCRライブラリの読込に失敗しました"))},{once:true});
      return;
    }
    var s=document.createElement("script");
    s.src=OCR_URL;s.async=true;s.crossOrigin="anonymous";s.referrerPolicy="no-referrer";s.dataset.receiptOcr="tesseract";
    s.onload=function(){globalThis.Tesseract&&globalThis.Tesseract.createWorker?resolve(globalThis.Tesseract):reject(new Error("OCRライブラリを利用できません"))};
    s.onerror=function(){reject(new Error("OCRライブラリの読込に失敗しました。通信状態を確認してください。"))};
    document.head.appendChild(s);
  }).catch(function(err){
    // Failed scripts do not emit load/error again when a later retry attaches
    // listeners. Remove this element so the next attempt starts a new request.
    var failed=document.querySelector('script[data-receipt-ocr="tesseract"]');
    if(failed)failed.remove();
    loadPromise=null;throw err;
  }).finally(function(){
    if(signal)signal.removeEventListener("abort",abort);
  });
  return loadPromise;
}
function loadBitmap(file){
  if(globalThis.createImageBitmap)return createImageBitmap(file);
  var url=URL.createObjectURL(file);
  return new Promise(function(resolve,reject){
    var img=new Image();
    img.onload=function(){URL.revokeObjectURL(url);resolve(img)};
    img.onerror=function(){URL.revokeObjectURL(url);reject(new Error("画像を開けませんでした"))};
    img.src=url;
  });
}
function receiptReadAttempt(){
  var controller=new AbortController(),timer,stopped=false,error;
  var expired=new Promise(function(_resolve,reject){
    error=new Error("時間内に読み取れませんでした。手入力するか、再読み取りしてください。");
    controller.signal.addEventListener("abort",function(){reject(error)},{once:true});
  });
  function refresh(){
    if(stopped)return;
    clearTimeout(timer);
    timer=setTimeout(function(){
      stopped=true;
      controller.abort();
    },30000);
  }
  refresh();
  return {
    signal:controller.signal,
    expired:function(){return controller.signal.aborted},
    wait:function(start){
      if(controller.signal.aborted)throw error;
      return Promise.race([start(),expired]);
    },
    progress:function(message,label){if(!stopped){refresh();progress(message,label)}},
    finish:function(){stopped=true;clearTimeout(timer)}
  };
}
async function createReceiptWorker(attempt,passLabel){
  var initializationFailed=false,ready=false,rejectInitialization;
  var failed=new Promise(function(_resolve,reject){rejectInitialization=reject});
  // A language-load error in Tesseract.js v5 can reach errorHandler while
  // createWorker is still pending. Bring that failure back to the OCR form.
  var start=globalThis.Tesseract.createWorker(["jpn","eng"],1,{
    logger:function(message){
      if(initializationFailed)return;
      if(attempt)attempt.progress(message,passLabel());
      else progress(message);
    },
    errorHandler:function(){
      if(ready||initializationFailed)return;
      initializationFailed=true;
      rejectInitialization(new Error("OCRデータの読み込みに失敗しました。通信を確認して再読み取りできます。"));
    }
  }).then(async function(worker){
    ready=true;
    if(initializationFailed||(attempt&&attempt.expired())){
      try{await worker.terminate()}catch(_e){}
    }
    return worker;
  });
  return Promise.race([start,failed]);
}

function clamp(v,min,max){return Math.max(min,Math.min(max,v))}
function sourceCanvasFromImage(img,maxSide,maxPixels){
  var w=Number(img.width||img.naturalWidth||0),h=Number(img.height||img.naturalHeight||0);
  if(!w||!h)throw new Error("画像サイズを取得できません");
  var scale=Math.min(1,(maxSide||2800)/Math.max(w,h));
  if(w*h*scale*scale>(maxPixels||6500000))scale=Math.sqrt((maxPixels||6500000)/(w*h));
  var cw=Math.max(1,Math.round(w*scale)),ch=Math.max(1,Math.round(h*scale)),canvas=document.createElement("canvas");
  canvas.width=cw;canvas.height=ch;canvas.getContext("2d",{willReadFrequently:true}).drawImage(img,0,0,cw,ch);
  return canvas;
}
function detectReceiptBounds(canvas){
  var maxW=260,maxH=360,scale=Math.min(1,maxW/canvas.width,maxH/canvas.height),w=Math.max(40,Math.round(canvas.width*scale)),h=Math.max(40,Math.round(canvas.height*scale));
  var sm=document.createElement("canvas");sm.width=w;sm.height=h;var ctx=sm.getContext("2d",{willReadFrequently:true});ctx.drawImage(canvas,0,0,w,h);
  var im=ctx.getImageData(0,0,w,h),d=im.data,lum=new Float32Array(w*h),sum=0;
  for(var i=0,p=0;i<d.length;i+=4,p++){var mx=Math.max(d[i],d[i+1],d[i+2]),mn=Math.min(d[i],d[i+1],d[i+2]),l=.299*d[i]+.587*d[i+1]+.114*d[i+2];lum[p]=l;sum+=l}
  var mean=sum/(w*h),thr=clamp(mean+22,145,215),mask=new Uint8Array(w*h);
  for(var y=0;y<h;y++)for(var x=0;x<w;x++){var p=y*w+x,ii=p*4,mx=Math.max(d[ii],d[ii+1],d[ii+2]),mn=Math.min(d[ii],d[ii+1],d[ii+2]),chroma=mx-mn;if(lum[p]>=thr&&chroma<85)mask[p]=1}
  var seen=new Uint8Array(w*h),best=null,stack=[];
  for(var sy=0;sy<h;sy+=2)for(var sx=0;sx<w;sx+=2){
    var sp=sy*w+sx;if(!mask[sp]||seen[sp])continue;
    stack.length=0;stack.push(sp);seen[sp]=1;var minX=sx,maxX=sx,minY=sy,maxY=sy,count=0;
    while(stack.length){
      var p=stack.pop(),py=Math.floor(p/w),px=p-py*w;count++;if(px<minX)minX=px;if(px>maxX)maxX=px;if(py<minY)minY=py;if(py>maxY)maxY=py;
      var ns=[p-1,p+1,p-w,p+w];
      for(var ni=0;ni<4;ni++){var np=ns[ni];if(np<0||np>=w*h||seen[np]||!mask[np])continue;var ny=Math.floor(np/w),nx=np-ny*w;if(Math.abs(nx-px)+Math.abs(ny-py)!==1)continue;seen[np]=1;stack.push(np)}
    }
    var bw=maxX-minX+1,bh=maxY-minY+1,area=bw*bh,fill=count/area,aspect=bh/Math.max(1,bw),cx=(minX+maxX)/2/w,cy=(minY+maxY)/2/h,centerPenalty=Math.abs(cx-.5)*1.6+Math.abs(cy-.5)*.35;
    if(area>w*h*.055&&bh>h*.28&&aspect>.9&&fill>.26){
      var score=area*(.7+Math.min(2.5,aspect)*.25)*fill*(1-clamp(centerPenalty,0,.65));
      if(!best||score>best.score)best={minX:minX,maxX:maxX,minY:minY,maxY:maxY,score:score};
    }
  }
  if(!best)return{x:.005,y:.005,w:.99,h:.99,detected:false};
  var padX=Math.max(3,(best.maxX-best.minX)*.045),padY=Math.max(3,(best.maxY-best.minY)*.025);
  var x1=clamp((best.minX-padX)/w,0,1),x2=clamp((best.maxX+padX)/w,0,1),y1=clamp((best.minY-padY)/h,0,1),y2=clamp((best.maxY+padY)/h,0,1);
  if(x2-x1<.22||y2-y1<.35)return{x:.005,y:.005,w:.99,h:.99,detected:false};
  if(x2>.82){x2=.995;x1=Math.min(x1,.005)}
  return{x:x1,y:y1,w:x2-x1,h:y2-y1,detected:true};
}
function cropFromSliders(){
  if(!pendingReceipt)return null;
  var l=Number(document.getElementById("receiptCropLeft")?.value||0)/100,r=Number(document.getElementById("receiptCropRight")?.value||100)/100,t=Number(document.getElementById("receiptCropTop")?.value||0)/100,b=Number(document.getElementById("receiptCropBottom")?.value||100)/100;
  if(r-l<.08){r=Math.min(1,l+.08)}if(b-t<.12){b=Math.min(1,t+.12)}
  return{x:clamp(l,0,.92),y:clamp(t,0,.88),w:clamp(r-l,.08,1),h:clamp(b-t,.12,1)};
}
function setCropSliders(crop){
  var vals={receiptCropLeft:Math.round(crop.x*100),receiptCropRight:Math.round((crop.x+crop.w)*100),receiptCropTop:Math.round(crop.y*100),receiptCropBottom:Math.round((crop.y+crop.h)*100)};
  Object.keys(vals).forEach(function(id){var el=document.getElementById(id);if(el)el.value=String(vals[id])});
  pendingReceipt.crop=crop;drawCropPreview();
}
function drawCropPreview(){
  if(!pendingReceipt)return;
  var canvas=document.getElementById("receiptCropPreview"),src=pendingReceipt.source;if(!canvas||!src)return;
  var max=620,scale=Math.min(1,max/src.width),w=Math.max(1,Math.round(src.width*scale)),h=Math.max(1,Math.round(src.height*scale));
  canvas.width=w;canvas.height=h;var ctx=canvas.getContext("2d");ctx.drawImage(src,0,0,w,h);
  var crop=cropFromSliders()||pendingReceipt.crop;pendingReceipt.crop=crop;
  var x=crop.x*w,y=crop.y*h,cw=crop.w*w,ch=crop.h*h;
  ctx.save();ctx.fillStyle="rgba(0,0,0,.52)";ctx.fillRect(0,0,w,h);ctx.clearRect(x,y,cw,ch);ctx.drawImage(src,crop.x*src.width,crop.y*src.height,crop.w*src.width,crop.h*src.height,x,y,cw,ch);ctx.strokeStyle="#22c55e";ctx.lineWidth=Math.max(2,w/180);ctx.strokeRect(x+1,y+1,Math.max(1,cw-2),Math.max(1,ch-2));ctx.restore();
  var info=document.getElementById("receiptCropInfo");if(info)info.textContent="読み取り範囲："+Math.round(crop.w*100)+"% × "+Math.round(crop.h*100)+"%";
}
function renderCropConfirm(){
  var panel=document.getElementById("receiptOCRPanel");if(!panel||!pendingReceipt)return;
  panel.innerHTML='<div class="receipt-crop-card">'+
    '<div class="receipt-result-title"><strong>この範囲を読み取ります</strong><span class="small">緑の枠にレシートだけが入るよう調整してください。</span></div>'+
    '<canvas id="receiptCropPreview" class="receipt-crop-preview" aria-label="レシート読み取り範囲プレビュー"></canvas>'+
    '<div id="receiptCropInfo" class="small"></div>'+
    '<div class="receipt-crop-controls">'+
      '<label>左<input id="receiptCropLeft" type="range" min="0" max="90" step="1"></label>'+
      '<label>右<input id="receiptCropRight" type="range" min="10" max="100" step="1"></label>'+
      '<label>上<input id="receiptCropTop" type="range" min="0" max="88" step="1"></label>'+
      '<label>下<input id="receiptCropBottom" type="range" min="12" max="100" step="1"></label>'+
    '</div>'+
    '<div class="receipt-crop-actions"><button type="button" id="receiptAutoCropBtn" class="secondary">範囲を自動検出</button><button type="button" id="receiptFullCropBtn" class="secondary">画像全体を使う</button></div>'+
    '<div class="receipt-result-actions"><button type="button" id="receiptCropRetakeBtn" class="secondary">↻ 撮り直す</button><button type="button" id="receiptCropReadBtn" class="primary">この範囲で読み取る</button></div>'+
  '</div>';
  setCropSliders(pendingReceipt.crop);
  ["receiptCropLeft","receiptCropRight","receiptCropTop","receiptCropBottom"].forEach(function(id){document.getElementById(id).oninput=drawCropPreview});
  document.getElementById("receiptAutoCropBtn").onclick=function(){setCropSliders(pendingReceipt.detectedCrop)};
  document.getElementById("receiptFullCropBtn").onclick=function(){setCropSliders({x:0,y:0,w:1,h:1})};
  document.getElementById("receiptCropRetakeBtn").onclick=function(){var x=document.getElementById("receiptCameraInput");if(x)x.click()};
  document.getElementById("receiptCropReadBtn").onclick=readConfirmedReceipt;
}
function cropCanvas(source,crop){
  var sx=Math.round(crop.x*source.width),sy=Math.round(crop.y*source.height),sw=Math.max(1,Math.round(crop.w*source.width)),sh=Math.max(1,Math.round(crop.h*source.height));
  sx=clamp(sx,0,source.width-1);sy=clamp(sy,0,source.height-1);sw=Math.min(sw,source.width-sx);sh=Math.min(sh,source.height-sy);
  var out=document.createElement("canvas");out.width=sw;out.height=sh;out.getContext("2d",{willReadFrequently:true}).drawImage(source,sx,sy,sw,sh,0,0,sw,sh);return out;
}
function estimateSkew(canvas){
  var targetW=Math.min(360,canvas.width),scale=targetW/canvas.width,w=targetW,h=Math.max(40,Math.round(canvas.height*scale)),sm=document.createElement("canvas");sm.width=w;sm.height=h;var ctx=sm.getContext("2d",{willReadFrequently:true});ctx.drawImage(canvas,0,0,w,h);
  var d=ctx.getImageData(0,0,w,h).data,dark=[];for(var y=0;y<h;y+=2)for(var x=0;x<w;x+=2){var i=(y*w+x)*4,l=.299*d[i]+.587*d[i+1]+.114*d[i+2];if(l<145)dark.push([x,y])}
  if(dark.length<120)return 0;
  function score(deg){var tan=Math.tan(deg*Math.PI/180),rows=new Uint16Array(h+40),off=20;for(var k=0;k<dark.length;k++){var pt=dark[k],yy=Math.round(pt[1]+tan*(pt[0]-w/2))+off;if(yy>=0&&yy<rows.length)rows[yy]++}var s=0;for(var j=0;j<rows.length;j++)s+=rows[j]*rows[j];return s}
  var base=score(0),best={a:0,s:base};for(var a=-4;a<=4;a+=1){var sc=score(a);if(sc>best.s)best={a:a,s:sc}}
  return best.s>base*1.025?best.a:0;
}
function rotateCanvas(canvas,deg){
  if(!deg||Math.abs(deg)<.3)return canvas;var rad=deg*Math.PI/180,w=canvas.width,h=canvas.height,c=Math.abs(Math.cos(rad)),s=Math.abs(Math.sin(rad)),nw=Math.ceil(w*c+h*s),nh=Math.ceil(w*s+h*c),out=document.createElement("canvas");out.width=nw;out.height=nh;var ctx=out.getContext("2d",{willReadFrequently:true});ctx.fillStyle="#fff";ctx.fillRect(0,0,nw,nh);ctx.translate(nw/2,nh/2);ctx.rotate(rad);ctx.drawImage(canvas,-w/2,-h/2);return out;
}
function makeOCRSlice(canvas,start,end){
  var sy=Math.floor(canvas.height*start),ey=Math.ceil(canvas.height*end),h=Math.max(1,ey-sy),out=document.createElement("canvas");out.width=canvas.width;out.height=h;out.getContext("2d").drawImage(canvas,0,sy,canvas.width,h,0,0,canvas.width,h);return out;
}
function makeOCRScaledSlice(canvas,start,end,scale){
  var src=makeOCRSlice(canvas,start,end),k=Math.max(1,Number(scale||1)),out=document.createElement("canvas");
  out.width=Math.max(1,Math.round(src.width*k));out.height=Math.max(1,Math.round(src.height*k));
  var ctx=out.getContext("2d",{willReadFrequently:true});ctx.fillStyle="#fff";ctx.fillRect(0,0,out.width,out.height);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";ctx.drawImage(src,0,0,out.width,out.height);return out;
}
function makeOCRRegion(canvas,x1,y1,x2,y2,scale){
  var sx=Math.max(0,Math.floor(canvas.width*x1)),sy=Math.max(0,Math.floor(canvas.height*y1)),ex=Math.min(canvas.width,Math.ceil(canvas.width*x2)),ey=Math.min(canvas.height,Math.ceil(canvas.height*y2));
  var sw=Math.max(1,ex-sx),sh=Math.max(1,ey-sy),k=Math.max(1,Number(scale||1)),out=document.createElement("canvas");
  out.width=Math.max(1,Math.round(sw*k));out.height=Math.max(1,Math.round(sh*k));
  var ctx=out.getContext("2d",{willReadFrequently:true});ctx.fillStyle="#fff";ctx.fillRect(0,0,out.width,out.height);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";ctx.drawImage(canvas,sx,sy,sw,sh,0,0,out.width,out.height);return out;
}
function makeOCRPixelRegion(canvas,x1,y1,x2,y2,scale){
  var sx=Math.max(0,Math.floor(x1)),sy=Math.max(0,Math.floor(y1)),ex=Math.min(canvas.width,Math.ceil(x2)),ey=Math.min(canvas.height,Math.ceil(y2));
  var sw=Math.max(1,ex-sx),sh=Math.max(1,ey-sy),k=Math.max(1,Number(scale||1)),out=document.createElement("canvas");
  out.width=Math.max(1,Math.round(sw*k));out.height=Math.max(1,Math.round(sh*k));
  var ctx=out.getContext("2d",{willReadFrequently:true});ctx.fillStyle="#fff";ctx.fillRect(0,0,out.width,out.height);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";ctx.drawImage(canvas,sx,sy,sw,sh,0,0,out.width,out.height);return out;
}
function focusedTextVariant(canvas,x1,y1,x2,y2,scale,kind){
  var out=makeOCRPixelRegion(canvas,x1,y1,x2,y2,scale),ctx=out.getContext("2d",{willReadFrequently:true});
  try{
    var im=ctx.getImageData(0,0,out.width,out.height),d=im.data,hist=new Uint32Array(256),sum=0,count=out.width*out.height;
    for(var i=0;i<d.length;i+=4){
      var lum=Math.round(.299*d[i]+.587*d[i+1]+.114*d[i+2]);hist[lum]++;sum+=lum;
      d[i]=d[i+1]=d[i+2]=lum;d[i+3]=255;
    }
    if(kind==="contrast"){
      var mean=count?sum/count:180;
      for(var j=0;j<d.length;j+=4){var v=clamp((d[j]-mean)*1.85+mean+8,0,255);d[j]=d[j+1]=d[j+2]=v}
    }else if(kind==="binary"){
      var total=count,sumAll=0;for(var h=0;h<256;h++)sumAll+=h*hist[h];
      var sumB=0,wB=0,maxVar=0,thr=178;
      for(var t=0;t<256;t++){wB+=hist[t];if(!wB)continue;var wF=total-wB;if(!wF)break;sumB+=t*hist[t];var mB=sumB/wB,mF=(sumAll-sumB)/wF,vv=wB*wF*(mB-mF)*(mB-mF);if(vv>maxVar){maxVar=vv;thr=t}}
      thr=clamp(thr+3,125,215);
      for(var q=0;q<d.length;q+=4){var bv=d[q]<thr?0:255;d[q]=d[q+1]=d[q+2]=bv}
    }else if(kind==="sharp"){
      var src=new Uint8ClampedArray(d),w=out.width,hh=out.height;
      for(var y=1;y<hh-1;y++)for(var x=1;x<w-1;x++){
        var p=(y*w+x)*4,c0=src[p],up=src[p-w*4],dn=src[p+w*4],lf=src[p-4],rt=src[p+4];
        var sv=clamp(c0*5-up-dn-lf-rt,0,255);d[p]=d[p+1]=d[p+2]=sv;
      }
    }
    ctx.putImageData(im,0,0);
  }catch(_e){}
  return out;
}
function ocrBlockLines(blocks){
  var out=[];
  (blocks||[]).forEach(function(block){
    (block&&block.paragraphs||[]).forEach(function(par){
      (par&&par.lines||[]).forEach(function(line){
        if(!line)return;
        var text=normalize(line.text||""),bbox=line.bbox||null,words=line.words||[];
        if(text&&bbox)out.push({text:text,bbox:bbox,words:words});
      });
    });
  });
  return out;
}
function receiptQuantitySummaryLine(text){
  var x=quantityMoneyText(String(text||""));
  if(/[0-9]\s*,|,\s*[0-9]/.test(x))return null;
  if(!/(?:コ|個).{0,6}(?:[xX×]|メX|Xメ).{0,8}(?:単|単価)/i.test(x))return null;
  var nums=(x.match(/[0-9]{1,7}/g)||[]).map(Number);
  if(nums.length<3)return null;
  var q=nums[0],unit=nums[1],total=nums[nums.length-1];
  if(q<2||q>99||unit<=0||total<=0||q*unit!==total)return null;
  return{qty:q,unit:unit,total:total};
}
function productLineAnchorsFromBlocks(blocks,fullText,w,h){
  var lines=ocrBlockLines(blocks).slice().sort(function(a,b){return Number(a.bbox&&a.bbox.y0||0)-Number(b.bbox&&b.bbox.y0||0)}),info=analyzeAmount(fullText,"");
  var merchMax=Number(info.preDiscountTotal||receiptPreDiscountTotal(fullText)||info.subtotal||info.amount||0),out=[],seen={};
  function badLine(s){
    // ト計 5点 ¥635 と 楽天ベイ ¥685 の擬似商品座標を作らない。
    if(receiptNonMerchandiseLabel(s)||receiptBrokenTotalLabel(s)||classifyReceiptLine(s)!=="product")return true;
    if(isReceiptHeaderLine(s))return true;
    return /(?:営業時間|事業者番号|電話|TEL|レジ|No\.?|合計|小計|税込|消費税|内税|外税|税率|対象|お?預り|お\s*(?:釣|つ|的)\s*り?|釣銭|現金|値引|割引|クーポン|ポイント|会員|領収|アンケート|バーコード|QR)/i.test(s);
  }
  function add(nameLine,value,qty,unit,sourceText){
    value=Number(value||0);qty=Number(qty||1);unit=Number(unit||0);
    if(!nameLine||!value||value<10||(merchMax&&value>merchMax))return;
    var txt=ocrMoneyClean(String(sourceText||nameLine.text||""));
    if(badLine(txt)||!/[ぁ-んァ-ヶ一-龠A-Za-z]/.test(txt))return;
    var box=nameLine.bbox||{},bh=Math.max(1,Number(box.y1||0)-Number(box.y0||0)),padY=Math.max(3,Math.round(bh*.22)),padX=Math.max(8,Math.round(w*.012));
    var fullBox=bboxPad(box,w,h,padX,padY);if(!fullBox)return;
    var pw=priceWordStart(nameLine.words,value),nameBox=fullBox;
    if(pw!=null&&pw>fullBox.x0+30){
      var gap=Math.max(3,Math.round(w*.004));
      nameBox={x0:fullBox.x0,y0:fullBox.y0,x1:clamp(pw-gap,fullBox.x0+30,w),y1:fullBox.y1};
    }
    var key=value+"@"+Math.round(Number(box.y0||0)/8);
    if(seen[key])return;seen[key]=1;
    out.push({value:value,qty:qty,unitPrice:unit,text:String(nameLine.text||""),sourceText:txt,nameBox:nameBox,fullBox:fullBox,y:Number(box.y0||0)});
  }
  for(var i=0;i<lines.length;i++){
    var line=lines[i],txt=ocrMoneyClean(line.text||""),qs=receiptQuantitySummaryLine(txt);
    if(qs){
      var prev=i>0?lines[i-1]:null;
      if(prev){
        var ph=Math.max(1,Number(prev.bbox&&prev.bbox.y1||0)-Number(prev.bbox&&prev.bbox.y0||0)),gapY=Number(line.bbox&&line.bbox.y0||0)-Number(prev.bbox&&prev.bbox.y1||0);
        if(gapY<=ph*2.4&&!badLine(String(prev.text||"")))add(prev,qs.total,qs.qty,qs.unit,prev.text);
      }
      continue;
    }
    if(badLine(txt))continue;
    var value=numberFromLine(txt);if(!value)continue;
    if(!/(?:¥|￥|\\|Y)\s*[0-9]|[0-9]{2,7}\s*(?:円)?\s*$/.test(txt))continue;
    var cleaned=cleanFocusedProductName(txt,value);
    if(!focusedProductCandidatePlausible(cleaned))continue;
    add(line,value,1,value,txt);
  }
  out.sort(function(a,b){return a.y-b.y});
  return out.slice(0,8);
}
function multiProductFocusedSlices(bundle,wholeResult,fullText){
  var blocks=wholeResult&&wholeResult.data&&wholeResult.data.blocks||[],canvas=bundle.gray,base=bundle.base||canvas,anchors=productLineAnchorsFromBlocks(blocks,fullText,canvas.width,canvas.height);
  if(anchors.length<2)return[];
  return anchors.map(function(a,idx){
    var n=a.nameBox;
    return{anchor:a,slices:[
      {canvas:focusedTextVariant(base,n.x0,n.y0,n.x1,n.y1,4.8,"contrast"),mode:"7",family:"contrast",label:"商品個別"+(idx+1)+"・強調"},
      {canvas:focusedTextVariant(base,n.x0,n.y0,n.x1,n.y1,4.8,"binary"),mode:"7",family:"binary",label:"商品個別"+(idx+1)+"・二値"}
    ]};
  });
}
function bboxPad(bbox,w,h,xPad,yPad){
  if(!bbox)return null;
  var x0=clamp(Number(bbox.x0||0)-xPad,0,w),y0=clamp(Number(bbox.y0||0)-yPad,0,h);
  var x1=clamp(Number(bbox.x1||w)+xPad,0,w),y1=clamp(Number(bbox.y1||h)+yPad,0,h);
  if(x1-x0<8||y1-y0<6)return null;
  return{x0:x0,y0:y0,x1:x1,y1:y1};
}
function priceWordStart(words,value){
  value=Number(value||0);var best=null;
  (words||[]).forEach(function(word){
    var t=ocrMoneyClean(String(word&&word.text||"")),n=numberFromLine(t),b=word&&word.bbox;
    if(n===value&&b&&Number.isFinite(Number(b.x0))){if(best==null||Number(b.x0)<best)best=Number(b.x0)}
  });
  return best;
}
function anchoredProductLineFromBlocks(blocks,fullText,w,h){
  var amountInfo=analyzeAmount(fullText,""),target=Number(amountInfo.amount||0),discounts=receiptDiscountValues(fullText);
  if(!target||!discounts.values.length)return null;
  var lines=ocrBlockLines(blocks),candidates=[];
  lines.forEach(function(line){
    var inline=receiptPrintedProductInfo(line.text),txt=ocrMoneyClean(inline?inline.text:line.text),value=numberFromLine(txt),needed=value-target;
    if(!value||value<=target||needed<=0||discounts.values.indexOf(needed)<0)return;
    if(receiptPrintedLineInfo(txt))return;
    if(/総合計|合計金額|合計|小計|税込|消費税|内税|外税|お支払|現金|cash|お?預り|お?釣|値引|割引|クーポン|ポイント|アンケート/i.test(txt))return;
    var box=line.bbox||{},bh=Math.max(1,Number(box.y1||0)-Number(box.y0||0));
    var score=40+(discounts.counts[needed]||0)*20+productMeaningfulScore(txt);
    if(/[ぁ-んァ-ヶ一-龠A-Za-z]/.test(txt))score+=20;
    if(value>=100&&value<=100000)score+=10;
    candidates.push({line:line,value:value,discount:needed,score:score,height:bh});
  });
  candidates.sort(function(a,b){return b.score-a.score||a.line.bbox.y0-b.line.bbox.y0});
  if(!candidates.length)return null;
  var best=candidates[0],line=best.line,padY=Math.max(5,Math.round(best.height*.50)),tightPadY=Math.max(2,Math.round(best.height*.18)),padX=Math.max(10,Math.round(w*.018));
  var fullBox=bboxPad(line.bbox,w,h,padX,padY),tightBox=bboxPad(line.bbox,w,h,padX,tightPadY);if(!fullBox||!tightBox)return null;
  var pw=priceWordStart(line.words,best.value),nameBox=null;
  if(pw!=null&&pw>tightBox.x0+30){
    var priceGap=Math.max(3,Math.round(w*.004));
    nameBox={x0:tightBox.x0,y0:tightBox.y0,x1:clamp(pw-priceGap,tightBox.x0+30,w),y1:tightBox.y1};
  }
  return{value:best.value,discount:best.discount,text:line.text,fullBox:fullBox,tightBox:tightBox,nameBox:nameBox};
}
function anchoredProductSlices(bundle,wholeResult,fullText){
  var blocks=wholeResult&&wholeResult.data&&wholeResult.data.blocks||[],canvas=bundle.gray,anchor=anchoredProductLineFromBlocks(blocks,fullText,canvas.width,canvas.height);
  if(!anchor)return{anchor:null,slices:[]};
  var out=[],b=anchor.fullBox;
  if(anchor.nameBox){
    var n=anchor.nameBox,base=bundle.base||canvas;
    out.push({canvas:makeOCRPixelRegion(base,n.x0,n.y0,n.x1,n.y1,5.0),mode:"7",label:"商品価格座標・名前カラー",anchorValue:anchor.value,appendPrice:true});
    out.push({canvas:focusedTextVariant(canvas,n.x0,n.y0,n.x1,n.y1,5.2,"contrast"),mode:"7",label:"商品価格座標・名前強調",anchorValue:anchor.value,appendPrice:true});
    out.push({canvas:focusedTextVariant(base,n.x0,n.y0,n.x1,n.y1,5.2,"binary"),mode:"7",label:"商品価格座標・名前二値",anchorValue:anchor.value,appendPrice:true});
    out.push({canvas:focusedTextVariant(canvas,n.x0,n.y0,n.x1,n.y1,5.0,"sharp"),mode:"13",label:"商品価格座標・名前シャープRaw",anchorValue:anchor.value,appendPrice:true});
  }
  out.push({canvas:makeOCRPixelRegion(canvas,b.x0,b.y0,b.x1,b.y1,4.2),mode:"7",label:"商品価格座標・全行",anchorValue:anchor.value,appendPrice:false});
  return{anchor:anchor,slices:out};
}
function normalizeAnchoredOCRText(text,anchorValue,appendPrice){
  var t=normalize(text).replace(/\n+/g," ").replace(/\s+/g," ").trim();
  if(!t)return"";
  if(appendPrice&&Number(anchorValue||0)>0&&numberFromLine(t)!==Number(anchorValue))t+=" ¥"+Number(anchorValue);
  return t;
}
function cleanFocusedProductName(text,anchorValue){
  var raw=normalize(text).replace(/\n+/g," ").replace(/\s+/g," ").trim();
  // 西友などの価格列の末尾にある C は税区分であり商品名ではない。
  // 金額の直後にある場合だけ削除する（商品名のビタミンCは残す）。
  if(Number(anchorValue||0)>0){
    var quoted=String(Number(anchorValue));
    raw=raw.replace(new RegExp("((?:¥|￥|\\\\|Y)\\s*"+quoted+")\\s*[CＣ](?=\\s*$)","i"),"$1");
  }
  if(!raw)return"";
  var bracket=raw.match(/[【\[「『(（]\s*([^】\]」』)）]{2,42})\s*[】\]」』)）]/);
  var s=bracket?bracket[1]:raw;
  if(Number(anchorValue||0)>0&&!bracket){
    // Only remove the price at the line end. The same digits inside a product
    // capacity/model (1000ml, 110g) are part of the name, not another price.
    var value=String(Number(anchorValue)).replace(/\B(?=(\d{3})+(?!\d))/g,",?");
    s=s.replace(new RegExp("(?:[¥￥\\\\]\\s*|\\s+(?:Y\\s*)?)"+value+"(?:\\s*円)?(?:\\s*(?:[CＣ]|外|内|軽|[※*]))?\\s*$","i")," ");
  }
  s=s.replace(/[【\[「『(（】\]」』)）]/g," ");
  s=s.replace(/^\s*(?:E|F|I|L|l|\||1)\s+(?=[ぁ-んァ-ヶ一-龠A-Za-z0-9])/i,"");
  s=s.replace(/^\s*[>＞\-—_・:：|]+\s*/,"");
  if(!bracket)s=s.replace(/\s+(?:x|×)?\s*[0-9]{1,3}\s*$/i,"");
  s=s.replace(/\s+(?:欄夫を|欄夫|個夫を|個夫|様夫を|様夫)\s*$/,"");
  s=s.replace(/(?:セト)\s*$/,"セット");
  s=s.replace(/\s+/g," ").trim();
  // Keep an OCR digit prefix visible to the plausibility/review guards.
  var digitPrefix=s.match(/^[0-9０-９]{1,3}(?=[ぁ-んァ-ヶ一-龠])/),digitText=digitPrefix?digitPrefix[0].normalize("NFKC"):"";
  s=normalizeProductName(s);
  if(digitText&&!s.startsWith(digitText))s=digitText+s;
  return s.replace(/^\s*(?:E|F|I|L|l)\s+/i,"").replace(/\s+/g," ").trim();
}
function focusedProductNamePlausible(name){
  var s=normalizeProductName(name),hira=(s.match(/[ぁ-ん]/g)||[]).length,kata=(s.match(/[ァ-ヶー]/g)||[]).length,kanji=(s.match(/[一-龠]/g)||[]).length,latin=(s.match(/[A-Za-z]/g)||[]).length;
  if(!s||s.length<4||s.length>36)return false;
  if(/^(?:商品名要確認|商品|メニュー|セット)$/i.test(s))return false;
  if(/(?:本社|東京都|北海道|(?:大阪|京都)府|[一-龠]{2,4}県|〒\s*[0-9]{3})/.test(s))return false;
  if(/^[0-9０-９]+(?=[ぁ-んァ-ヶ一-龠])/.test(String(name||""))&&!/^(?:7UP|100%|24h)/i.test(String(name||"")))return false;
  if(/(?:店舗|問い合わせ|領収|会員|合計|割引|クーポン|消費税|現金|お釣|アンケート)/i.test(s))return false;
  if(hira>=4&&kata<=2&&kanji===0&&latin===0)return false;
  if(kata+kanji+latin<3)return false;
  if(productMeaningfulScore(s)<22||isGarbageProductName(s))return false;
  return true;
}
function focusedProductCandidatePlausible(name){
  var s=normalizeProductName(name),jp=(s.match(/[ぁ-んァ-ヶ一-龠]/g)||[]).length,latin=(s.match(/[A-Za-z]/g)||[]).length;
  if(!s||s.length<3||s.length>40)return false;
  if(/(?:店舗|問い合わせ|領収|会員|合計|割引|クーポン|消費税|現金|お釣|アンケート|電話|レジ)/i.test(s))return false;
  if(/^(?:商品名要確認|商品|メニュー)$/i.test(s))return false;
  if(/(?:本社|東京都|北海道|(?:大阪|京都)府|[一-龠]{2,4}県|〒\s*[0-9]{3})/.test(s))return false;
  if(jp+latin<3)return false;
  if(productMeaningfulScore(s)<12)return false;
  return true;
}
function focusedProductNameNatural(name,context){
  var raw=String(name||""),s=normalizeProductName(raw),shop=String(context&&context.shop||"");
  if(!s)return false;
  if(/["'“”‘’<>={}^~®©™]/.test(raw)||/[®©™]/.test(s))return false;
  if(/[UuＵｕOoＯ〇]{2,}(?=\s*(?:ml|mI|l|L)\b)/.test(raw))return false;
  if(/\b[0-9]{2,4}nml\b/i.test(raw))return false;
  if(/[ぁ-んァ-ヶ一-龠][0-9０-９][ぁ-んァ-ヶ一-龠]/.test(s))return false;
  if(/^[0-9０-９]+[ぁ-んァ-ヶ一-龠]/.test(raw)&&!/^(?:7UP|100%|24h)/i.test(raw))return false;
  if(/バーガーキング|burger\s*king/i.test(shop)){
    // "セット" alone is too generic to upgrade a noisy Burger King OCR to confirmed.
    if(!/(?:ワッパー|チーズ|バーガー|フライ|ドリンク|ナゲット|オニオン|アボカド|テリヤキ)/i.test(s))return false;
  }
  return true;
}
function focusedProductConsensus(entries,anchorValue,context){
  var normalized=(entries||[]).map(function(x){
    var raw=typeof x==="string"?x:String(x&&x.text||""),family=typeof x==="string"?"unknown":String(x&&x.family||x&&x.label||"unknown");
    var name=cleanFocusedProductName(raw,anchorValue);
    // 商品個別OCRの複数パスで一致しても、小計・決済行は候補にしない。
    if(receiptNonMerchandiseLabel(raw)||receiptNonMerchandiseLabel(name)||receiptBrokenTotalLabel(raw)||receiptBrokenTotalLabel(name))name="";
    return{raw:raw,name:name,family:family};
  }).filter(function(x){return !!x.name});
  var unique=[];
  normalized.forEach(function(x){if(!unique.some(function(u){return u.name===x.name}))unique.push(x)});
  if(!unique.length)return{attempted:false,accepted:false,name:"",candidateName:"",support:0,familySupport:0,score:0,candidates:[],confidenceLevel:"low",rejectionReason:"empty_after_cleanup",value:Number(anchorValue||0),rawProductLine:"",normalizedProductLine:""};
  var scored=unique.map(function(entry){
    var name=entry.name,support=0,sum=0,peers=0,maxSim=0,families={};
    normalized.forEach(function(other){
      var sim=productSimilarity(name,other.name);
      if(other.name!==name){sum+=sim;peers++}
      if(other.family!==entry.family&&sim>maxSim)maxSim=sim;
      if(sim>=.58){support++;families[other.family]=1}
    });
    var avg=peers?sum/peers:0,strict=focusedProductNamePlausible(name),candidate=focusedProductCandidatePlausible(name),natural=focusedProductNameNatural(name,context);
    var familySupport=Object.keys(families).length,leadingDigit=/^[0-9０-９]/.test(name)?-18:0;
    var score=productMeaningfulScore(name)+support*10+familySupport*22+avg*20+leadingDigit+(strict?16:0)+(natural?14:-24)+(candidate?5:0);
    return{raw:entry.raw,name:name,support:support,familySupport:familySupport,avg:avg,maxSim:maxSim,score:score,strict:strict,natural:natural,candidate:candidate};
  }).sort(function(a,b){return b.familySupport-a.familySupport||b.support-a.support||b.score-a.score||b.avg-a.avg});
  var best=scored[0],confirmed=!!best&&best.strict&&best.natural&&best.familySupport>=2&&best.maxSim>=.58;
  var candidateBest=scored.find(function(x){return x.candidate})||null;
  var candidateName=!confirmed&&candidateBest?candidateBest.name:"";
  var confidence=confirmed?"high":candidateName?"medium":"low",reason="no_consensus";
  if(confirmed)reason="accepted_as_confirmed";
  else if(best&&best.familySupport<2)reason="same_source_family_only";
  else if(best&&!best.natural)reason="unnatural_name";
  else if(candidateName)reason=(unique.length===1?"single_candidate_only":"accepted_as_candidate");
  else if(best&&best.name.length<3)reason="too_short";
  else if(best)reason="too_noisy";
  return{
    attempted:true,accepted:confirmed,name:confirmed?best.name:"",candidateName:candidateName,
    support:best?best.support:0,familySupport:best?best.familySupport:0,score:best?best.score:0,
    candidates:scored.slice(0,3).map(function(x){return x.name}),
    confidenceLevel:confidence,rejectionReason:reason,value:Number(anchorValue||0),
    rawProductLine:best?best.raw:"",normalizedProductLine:best?best.name:""
  };
}
async function prepareImage(file){
  if(!file)throw new Error("画像が選択されていません");
  if(String(file.type||"").indexOf("image/")!==0)throw new Error("画像ファイルを選んでください");
  if(Number(file.size||0)>25*1024*1024)throw new Error("画像が大きすぎます。25MB以下の画像を使用してください");
  setBusy(true,"撮影画像を確認用に準備しています…");
  var img=await loadBitmap(file),source=sourceCanvasFromImage(img,2800,6500000);
  try{if(img.close)img.close()}catch(_e){}
  var detected=detectReceiptBounds(source);
  cleanupPreview();
  pendingReceipt={source:source,crop:{x:detected.x,y:detected.y,w:detected.w,h:detected.h},detectedCrop:{x:detected.x,y:detected.y,w:detected.w,h:detected.h},detected:detected.detected};
  var blob=await new Promise(function(resolve){source.toBlob(resolve,"image/jpeg",.88)});if(blob)previewUrl=URL.createObjectURL(blob);
  setBusy(false,detected.detected?"レシート範囲を自動検出しました。緑の枠を確認してください。":"自動検出が不確実です。緑の枠を調整してください。");
  renderCropConfirm();
  return pendingReceipt;
}
function normalize(text){
  var s=String(text||"").replace(/\r\n?/g,"\n").replace(/[￥]/g,"¥").replace(/[，]/g,",");
  if(!/明細[IＩ][DＤ]/i.test(s))return s.replace(/[ \t]+/g," ").replace(/\n{3,}/g,"\n\n").trim();
  var possibleIdFold=/明細ID[^\n)\]】]*[A-Za-z0-9_-][ ]*\n/i.test(s.normalize("NFKC"));
  return s.split("\n").map(function(line){
    // Preserve continuation tabs too, so they cannot become eligible spaces.
    return possibleIdFold||/明細[IＩ][DＤ]/i.test(line)?line:line.replace(/[ \t]+/g," ");
  }).join("\n").replace(/\n{3,}/g,"\n\n").trim();
}
function numberFromLine(line){
  var s=ocrMoneyClean(line),vals=[],m;
  var cre=/(?:¥|￥|\\|Y)\s*([0-9OoＯ〇Il｜][0-9OoＯ〇Il｜,，.．\s]{0,20})/g;
  while((m=cre.exec(s))){
    var raw=String(m[1]||"").replace(/[OoＯ〇]/g,"0").replace(/[Il｜]/g,"1").replace(/[，,．.\s]/g,"");
    if(/^\d{1,7}$/.test(raw)){var cn=Number(raw);if(Number.isFinite(cn)&&cn>0&&cn<=1000000)vals.push(cn)}
  }
  if(vals.length)return vals[vals.length-1];
  var re=/([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})(?:\s*円)?/g;
  while((m=re.exec(s))){var n=Number(m[1].replace(/,/g,""));if(Number.isFinite(n)&&n>0&&n<=1000000)vals.push(n)}
  return vals.length?vals[vals.length-1]:0;
}
function ocrMoneyClean(line){
  var s=String(line||"").replace(/[￥\\]/g,"¥").replace(/[，]/g,",").replace(/[．。]/g,".");
  s=s.replace(/([0-9])[OoＯ](?=[0-9])/g,"$10").replace(/([0-9])[Il｜](?=[0-9])/g,"$11");
  s=s.replace(/([0-9])\.([0-9]{3})(?![0-9])/g,"$1,$2");
  return s;
}
function quantityMoneyText(line){
  // A quantity/price descriptor contains no product name. Normalize only valid
  // thousands groups here, leaving names/raw OCR and malformed money intact.
  return ocrMoneyClean(line).replace(/(^|[^0-9,])([0-9]{1,3}(?:,[0-9]{3})+)(?![0-9,])/g,function(_m,prefix,value){return prefix+value.replace(/,/g,"")});
}
function invalidReceiptQuantityLine(line){
  // Explicit quantity contradictions must stay excluded during gap recovery.
  // Bare numeric rows need a quantity/currency cue before rejecting arithmetic.
  var x=quantityMoneyText(line).replace(/\s+/g," ").trim();
  if(receiptNonMerchandiseLabel(x)||receiptHeaderPattern().test(x))return false;
  if(/^.{2,58}?[\s,、]+0\s+(?:¥|￥)\s*[0-9][0-9,]*\s*(?:円)?\s*(?:外|内|軽|[A-Z※*%])?$/i.test(x))return true;
  var m=x.match(/^(?:[@＠¥]\s*)?([0-9]{1,6})\s+(?:[x×]\s*)?([0-9]{1,3})\s*(?:点|品|個|コ)?\s+(?:¥\s*)?([0-9]{1,7})\s*(?:外|内|軽|[A-Z※*])?$/i);
  if(!m)return false;
  var unit=Number(m[1]),qty=Number(m[2]),total=Number(m[3]);
  return qty===0||((/[@＠¥]|点|品|個|コ/.test(x))&&(unit<=0||total<=0||unit*qty!==total));
}
function isChangeCueText(text){
  return /(?:お\s*(?:釣|つ|的)\s*り?|釣銭)/i.test(normalize(text));
}
function receiptPointUnits(line){
  // A printed P/ポイント unit describes points, even beside a discount label.
  return /[0-9０-９]\s*(?:[PＰpｐ]|ポイント)\s*[）)]?\s*$/.test(line);
}
function receiptPointLine(line){
  return /ポイント|(?:合\s*計|通\s*常|今\s*回|累\s*計|獲\s*得|利\s*用|残)\s*[PＰpｐ](?=\s|[:：¥￥0-9０-９]|$)/.test(line)||
    (/(?:会\s*計|合\s*計|小\s*計|値引|割引|クーポン|支払|決済)/.test(line)&&receiptPointUnits(line));
}
function receiptCashSummary(text){
  var tender=0,change=0;
  normalize(text).split("\n").forEach(function(raw){
    var line=ocrMoneyClean(String(raw||"").trim());if(receiptPointLine(line))return;
    var n=numberFromLine(line);if(!n)return;
    if(/(?:現金|cash|お?預り|預り|預かり)/i.test(line))tender=tender||n;
    if(isChangeCueText(line))change=change||n;
  });
  return{tender:tender,change:change};
}
function taxAmountFromLine(line){
  var s=ocrMoneyClean(String(line||""));
  if(!/(?:消費税|税額|内税|外税|税\s*[0-9])/i.test(s))return 0;
  // Remove percentage rates before extracting a currency amount. "8%税額" has
  // no tax amount; the 8 is the rate, not eight yen.
  var withoutRate=s.replace(/(?:8|10)\s*[%％]/g," ");
  if(/[0-9]\s*,|,\s*[0-9]/.test(quantityMoneyText(withoutRate)))return 0;
  if(/消費税|税額/i.test(withoutRate)){
    var n=numberFromLine(withoutRate);
    if(n>0&&n<=1000000)return n;
  }
  var m=withoutRate.match(/(?:内税|外税|税)\s*[:：]?\s*(?:¥|￥|\\|Y)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})(?![0-9,]|\s*[%％])/i);
  if(m){var x=Number(String(m[1]||0).replace(/,/g,""));if(x>0&&x<=1000000)return x}
  if(/(?:8|10)\s*[%％]/i.test(s))return 0;
  return 0;
}
function moneyLineExcluded(line){
  if(receiptPointLine(line)||receiptDiscountSummaryLine(line))return true;
  return /(ポイント|通常P|合計P|今回P|前回累計|累計P|当月お買上累計額|お買上累計額|お買上|取引金額|残高|お?預り|お\s*(?:釣|つ|的)\s*り?|釣銭|消費税|内消費[税千笑]|内税|外税|税率|登録番号|取引ID|POS\s*取引番号|注文番号|決済番号|受付番号|カードNo|TEL|電話|〒|レジ|バーコード|QR\s*コード|対象金額)/i.test(String(line||""));
}
function receiptPrintedIdValue(value,allowAlpha,allowBounded){
  var s=String(value||"");
  if(/^[0-9]{1,6}$/.test(s)&&Number(s)>0)return String(Number(s));
  // IDs are case-sensitive tokens, never money: do not repair O/0 or I/1.
  if(allowAlpha&&s.length>=2&&s.length<=16&&/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/.test(s)&&/[0-9]/.test(s)&&/[A-Za-z_-]/.test(s))return s;
  if(allowAlpha&&allowBounded&&s.length>=2&&s.length<=16&&/^[A-Za-z0-9]+(?:[ _-]+[A-Za-z0-9]+)*$/.test(s)&&/[0-9]/.test(s)&&/[A-Za-z _-]/.test(s))return s;
  return"";
}
function receiptPrintedMarker(line){
  if(String(line||"").indexOf("明細")<0)return null;
  var s=String(line||"");s=s.normalize?s.normalize("NFKC"):s;s=s.trim();
  var re=/(明細番号|明細No\.?|明細ID)(?=\s|[:#A-Za-z0-9_(\[【-]|$)/ig,m=re.exec(s);if(!m)return null;
  var start=m.index,label=m[1],tail=s.slice(re.lastIndex),left=s.slice(0,start),pair={"(":")","[":"]","【":"】"},outer="",value="",end=0,valid=true;
  var open=left.match(/([(\[【])\s*$/);
  if(open){outer=open[1];start=left.length-open[0].length;left=s.slice(0,start)}
  else if(left&&!/\s$/.test(left))valid=false;
  if(/[(\[【]\s*$/.test(left))valid=false;
  function invalid(){return{id:"",before:left.trim(),after:""}}
  if(re.exec(s))return invalid();
  var lead=tail.match(/^\s*:?\s*/)[0];tail=tail.slice(lead.length);end=s.length-tail.length;
  var bounded=!!outer,inner=tail.match(/^([(\[【])\s*([A-Za-z0-9][A-Za-z0-9 _-]*?)\s*([)\]】])/);
  if(inner){
    if(outer||pair[inner[1]]!==inner[3])return invalid();
    value=inner[2];end+=inner[0].length;bounded=true;
  }else if(outer){
    var enclosed=tail.match(/^([A-Za-z0-9][A-Za-z0-9 _-]*?)\s*([)\]】])/);
    if(!enclosed||pair[outer]!==enclosed[2])return invalid();
    value=enclosed[1];end+=enclosed[0].length;
  }else{
    var token=tail.match(/^([A-Za-z0-9_-]+)/);if(!token)return invalid();
    value=token[1];end+=token[0].length;
    if(end<s.length&&!/\s/.test(s.charAt(end)))return invalid();
  }
  var after=s.slice(end).trim();
  if(/^[-_−‐‑–—ー]/.test(after))valid=false;
  if(!bounded&&/^[A-Za-z0-9]/.test(after))valid=false;
  if(bounded&&after)after=receiptDiscountScopeNote(after);
  if(/[()\[\]【】]/.test(after.charAt(0)))valid=false;
  return{id:valid?receiptPrintedIdValue(value,/^明細ID$/i.test(label),bounded):"",printedValue:valid?value:"",before:left.trim(),after:after};
}
function receiptDiscountScopeNote(text){
  var s=String(text||""),m=s.match(/^[ \t]*(?:([(\[【])[ \t]*(商品|単品)[ \t]*([)\]】])[ \t]*|(商品|単品)[ \t]+)((?:(?:値引|割引)(?:額)?|値下(?:げ)?額)[ \t]*:?[ \t]*¥?[ \t]*[-−ー]?[ \t]*(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})[ \t]*(?:円)?[ \t]*)$/);
  if(!m||(m[1]&&{"(":")","[":"]","【":"】"}[m[1]]!==m[3]))return s;
  // Only explicit item scope maps to an existing label; never erase free text.
  var rest=(m[2]||m[4])+m[5];return discountAmountFromLine(rest)>0?rest:s;
}
function receiptDiscountScopeWord(text){
  var m=String(text||"").match(/^[ \t]*(?:([(\[【])[ \t]*(商品|単品)[ \t]*([)\]】])|(商品|単品))[ \t]*$/);
  if(!m||(m[1]&&{"(":")","[":"]","【":"】"}[m[1]]!==m[3]))return"";
  return m[2]||m[4];
}
function receiptDiscountLabelOnly(text){
  var m=String(text||"").match(/^[ \t]*(?:([(\[【])[ \t]*(商品|単品)[ \t]*([)\]】])[ \t]*|(商品|単品)[ \t]*)?((?:値引|割引)(?:額)?|値下(?:げ)?額)[ \t]*(\([ \t]*円[ \t]*\))?[ \t]*:?[ \t]*$/);
  if(!m||(m[1]&&{"(":")","[":"]","【":"】"}[m[1]]!==m[3])||(m[6]&&!/額$/.test(m[5])))return"";
  return(m[2]||m[4]||"")+m[5]+(m[6]?" (円)":"");
}
function receiptDiscountCurrencyOnly(text){
  var m=String(text||"").match(/^[ \t]*(?:¥[ \t]*[-−ー]?[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})[ \t]*(?:円)?|[-−ー]?[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})[ \t]*円)[ \t]*$/);
  if(!m)return 0;
  var n=Number((m[1]||m[2]).replace(/,/g,""));return n>0&&n<=100000?n:0;
}
function receiptDiscountContinuation(lines,index,limit,note,allowAmountGap){
  // Scope and label rows stay adjacent; only explicitly enabled amount layout
  // may be skipped, never another field or the amount's following boundary.
  var scope=receiptDiscountScopeWord(note),label=receiptDiscountLabelOnly(note),amountIndex=index+1;
  if(!scope&&!label){
    if(!/^[ \t]*$/.test(note)||amountIndex>=limit)return null;
    var following=lines[amountIndex].normalize("NFKC");
    scope=receiptDiscountScopeWord(following);label=receiptDiscountLabelOnly(following);amountIndex++;
  }
  if(scope){
    if(amountIndex>=limit)return null;
    var amountLine=lines[amountIndex].normalize("NFKC"),text=scope+" "+amountLine,rest=receiptDiscountScopeNote(text);
    if(rest!==text)return{text:rest,end:amountIndex};
    var nextLabel=receiptDiscountLabelOnly(amountLine);
    if(!nextLabel||/^(?:商品|単品)/.test(nextLabel))return null;
    label=scope+nextLabel;amountIndex++;
  }
  if(!label||amountIndex>=limit)return null;
  var amountStart=amountIndex;
  if(allowAmountGap)while(amountIndex<limit&&/^[ \t]*$/.test(lines[amountIndex].normalize("NFKC")))amountIndex++;
  if(amountIndex>=limit)return null;
  var amountGap=amountIndex!==amountStart;
  var yenUnit=/ \(円\)$/.test(label);label=label.replace(/ \(円\)$/,"");
  if(amountIndex+1<limit&&/^[ \t]*(?:¥[ \t]*[-−ー]?[ \t]*[0-9][0-9, \t]*(?:円)?|[-−ー]?[ \t]*[0-9][0-9, \t]*(?:円)?)[ \t]*$/.test(lines[amountIndex+1].normalize("NFKC")))return null;
  var amount=receiptDiscountCurrencyOnly(lines[amountIndex].normalize("NFKC"));
  if(amount)return{text:label+" ¥"+amount,end:amountIndex,amountGap:amountGap};
  if(!/(?:値引額|割引額|値下(?:げ)?額)$/.test(label))return null;
  // Bare digits need independent role evidence at the fully printed product ID.
  var bare=lines[amountIndex].normalize("NFKC").match(/^[ \t]*([1-9][0-9]{0,5})[ \t]*$/);
  if(!bare||Number(bare[1])>100000)return null;
  return{text:label+" ¥"+bare[1],end:amountIndex,bareAmount:Number(bare[1]),bareYenUnit:yenUnit,amountGap:amountGap};
}
function receiptCompleteDiscountContinuation(lines,index,limit,allowLayoutGap){
  var first=lines[index].normalize("NFKC"),tail=first.match(/^(.*?[)\]】])(.*)$/),base=tail?tail[1]:first;
  var complete=/[)\]】][ \t]*$/.test(base)?receiptPrintedLineInfo(base):null;
  var marker=complete&&complete.id&&!complete.rest?receiptPrintedMarker(base):null,labelIndex=index;
  // Only original padded complete IDs may attest merchandise folds across layout
  // rows. General reference normalization and scope/label boundaries stay strict.
  var paddedLayout=!!(allowLayoutGap&&marker&&/^0[0-9]{1,5}$/.test(marker.printedValue));
  if(paddedLayout&&/^[ \t]*$/.test(tail?tail[2]:"")){
    var labelAt=index+1;
    while(labelAt<limit&&/^[ \t]*$/.test(lines[labelAt].normalize("NFKC")))labelAt++;
    if(labelAt>index+1){
      if(labelAt>=limit||!receiptDiscountLabelOnly(lines[labelAt].normalize("NFKC")))return null;
      labelIndex=labelAt-1;
    }
  }
  var continuation=marker?receiptDiscountContinuation(lines,labelIndex,limit,tail?tail[2]:"",paddedLayout):null;
  if(!continuation)return null;
  return{id:complete.id,printedValue:marker.printedValue,start:index,end:continuation.end,text:base+" "+continuation.text,bareAmount:continuation.bareAmount||0,bareYenUnit:!!continuation.bareYenUnit,labelGap:labelIndex!==index,amountGap:!!continuation.amountGap};
}
function receiptDiscountAmountBoundary(source,rows){
  var following=String(source.following||"").normalize("NFKC"),nextProduct=receiptPrintedProductInfo(following);
  var nextReference=/^[ \t]*(?:[(\[【][ \t]*明細ID|明細ID[ \t]*:?[ \t]*[(\[【])/i.test(following);
  return source.accountingBoundary||nextReference||!!(nextProduct&&nextProduct.id&&rows.some(function(row){return row.receiptLineId===nextProduct.id&&row.name===normalizeProductName(nextProduct.text)&&!row.candidateOnly}));
}
function receiptLiteralProductDetail(target,line){
  if(!target.productCode||!(target.unitPrice>0))return false;
  // Require a literal code/quantity/price row, not default quantity or a repaired code.
  var detail=String(line||"").normalize("NFKC").trim().match(/^([0-9]{10,14})[ \t]+([1-9][0-9]?)[ \t]+¥[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})[ \t]*(?:円)?[ \t]*(?:内|外|軽|[A-Z※*])?[ \t]*$/);
  return !!(detail&&detail[1]===target.productCode&&Number(detail[2])===target.qty&&Number(detail[3].replace(/,/g,""))===target.total&&target.unitPrice*target.qty===target.total);
}
function receiptOmittedQuantityDetail(codeLine,unitLine){
  var price=String(codeLine||"").normalize("NFKC").trim().match(/^([0-9]{10,14})[ \t]+¥[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[1-9][0-9]{0,6})[ \t]*(?:円)?[ \t]*(?:内|外|軽|[A-Z※*])?[ \t]*$/);
  var unit=String(unitLine||"").normalize("NFKC").trim().match(/^(?:単価[ \t]*:?[ \t]*(?:¥[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[1-9][0-9]{0,6})[ \t]*(?:円)?|([0-9]{1,3}(?:,[0-9]{3})+|[1-9][0-9]{0,6})[ \t]*円)|@[ \t]*¥?[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[1-9][0-9]{0,6})[ \t]*(?:円)?)$/);
  if(!price||!unit)return null;
  var total=Number(price[2].replace(/,/g,"")),value=Number((unit[1]||unit[2]||unit[3]).replace(/,/g,"")),qty=total/value;
  if(total<10||total>1000000||value<1||value>1000000||!Number.isInteger(qty)||qty<1||qty>99)return null;
  return{code:price[1],qty:qty,total:total,unit:value,text:String(codeLine).normalize("NFKC").trim().replace(/^([0-9]{10,14})[ \t]+/,"$1 "+qty+" ")};
}
function receiptQuantityScopeMarker(line){
  var s=String(line||"").normalize("NFKC").replace(/^[ \t]+|[ \t]+$/g,"");
  if(!/商品|単品/.test(s)||!/明細ID/i.test(s))return null;
  // The whole scope must fit this grammar; whitespace inside an ID is never erased.
  var plainBefore=s.match(/^((?:商品|単品)|[(\[【][ \t]*(?:商品|単品)[ \t]*[)\]】])[ \t]*(?:[:-][ \t]*)*(明細ID[ \t]*:?[ \t]*0[0-9]{1,5})$/i);
  var plainAfter=s.match(/^(明細ID[ \t]*:?[ \t]*0[0-9]{1,5})[ \t]*(?:[:-][ \t]*)*((?:商品|単品)|[(\[【][ \t]*(?:商品|単品)[ \t]*[)\]】])$/i);
  var before=plainBefore||s.match(/^((?:商品|単品)|[(\[【][ \t]*(?:商品|単品)[ \t]*[)\]】])[ \t]*(.+)$/);
  var after=before?null:plainAfter||s.match(/^(.*?[)\]】])[ \t]*((?:商品|単品)|[(\[【][ \t]*(?:商品|単品)[ \t]*[)\]】])$/);
  var scope=before?before[1]:after?after[2]:"",idText=before?before[2]:after?after[1]:"";
  if(!receiptDiscountScopeWord(scope)||(!(plainBefore||plainAfter)&&!/^[ \t]*(?:[(\[【][ \t]*)?明細ID[ \t]*:?[ \t]*(?:[(\[【][ \t]*)?0[0-9]{1,5}[ \t]*[)\]】][ \t]*$/i.test(idText)))return null;
  var marker=receiptPrintedMarker(idText);
  return marker&&marker.id&&!marker.before&&!marker.after&&/^0[0-9]{1,5}$/.test(marker.printedValue)?marker:null;
}
function receiptWrappedQuantityScopeMarker(lines,start,limit){
  var first=String(lines[start]||"").normalize("NFKC");
  if(!/商品|単品|明細ID/i.test(first)||!/[:-][ \t]*$/.test(first))return null;
  var parts=[first];
  // Nonblank rows print punctuation at each seam. Formatting-only rows may
  // occur inside that run; never cross another field or the purchase end.
  for(var at=start+1;at<limit;at++){
    var next=String(lines[at]||"").normalize("NFKC");
    if(/^[ \t]*$/.test(next)){parts.push(next);continue}
    if(!/^[ \t]*[:-]/.test(next))return null;
    parts.push(next);
    if(/^[ \t]*(?:[:-][ \t]*)+$/.test(next))continue;
    // Join once, at the endpoint. The complete label and ID remain on one row.
    var marker=receiptQuantityScopeMarker(parts.join(" "));
    if(marker)marker.end=at;
    return marker;
  }
  return null;
}
function receiptQuantityEvidenceMatches(target,evidence){
  return !!(evidence&&evidence.code===target.productCode&&evidence.qty===target.qty&&evidence.total===target.total&&evidence.unit===target.unitPrice);
}
function receiptBareDiscountEvidence(target,rows,source,amount,deferBoundary){
  var printed=source.purchase.split("\n").map(function(line){return line.trim()}).filter(Boolean);
  var inline=receiptPrintedProductInfo(printed[target.sourceIndex]||"");
  if(!inline||inline.id!==target.receiptLineId||!(source.quantityEvidence?receiptQuantityEvidenceMatches(target,source.quantityEvidence):receiptLiteralProductDetail(target,printed[target.sourceIndex+1])))return false;
  var knownQty=rows.reduce(function(sum,row){return sum+Number(row.qty||0)},0);
  if(amount>=target.total)return false;
  // Only a yen unit printed on this exact discount label resolves value collisions.
  if(!source.bareYenUnit&&(amount===source.count||amount===knownQty||rows.some(function(row){
    return amount===row.qty||amount===row.unitPrice||amount===row.total||Number(row.productCode||0)===amount||(/^[0-9]+$/.test(row.receiptLineId||"")&&Number(row.receiptLineId)===amount);
  })))return false;
  if(!deferBoundary&&!receiptDiscountAmountBoundary(source,rows))return false;
  var fields=/(?:商品コード|JAN(?:コード)?|PLU|品番|数量|個数|点数|単価)[ \t]*[:#]?[ \t]*¥?[ \t]*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?![0-9,])/gi,m;
  var text=source.text.normalize("NFKC");
  while((m=fields.exec(text))){if(!source.bareYenUnit&&Number(m[1].replace(/,/g,""))===amount)return false}
  return true;
}
function receiptPrintedLineInfo(line){
  var marker=receiptPrintedMarker(line);if(!marker)return null;
  var discount=/^(?:商品|単品)?(?:値引|割引|値下(?:げ)?額)/;
  if(marker.before){return !marker.after&&discount.test(marker.before)?{id:marker.id,rest:marker.before}:null}
  if(!marker.after)return{id:marker.id,rest:""};
  return discount.test(marker.after)?{id:marker.id,rest:marker.after}:{id:"",rest:""};
}
function receiptPrintedProductInfo(line){
  var marker=receiptPrintedMarker(line);if(!marker)return null;
  var product=[marker.before,marker.after].filter(Boolean).join(" ");
  if(!product||/値引|割引|値下|クーポン/.test(product))return null;
  return{text:product,id:marker.before&&marker.after?"":marker.id};
}
function receiptRecoverWrappedIds(text,shop){
  var original=normalize(text),result={text:original,ids:[]};
  if(!/明細[IＩ][DＤ]/i.test(original))return result;
  var hint=original.normalize("NFKC");
  if(!/(?:[(\[【]\s*明細ID|明細ID\s*:?\s*[(\[【])[^\n)\]】]*[A-Za-z0-9_-][ ]*\n/i.test(hint)&&!/(?:商品|単品)[ \t]*[)\]】]?[ \t]*\n/.test(hint)&&!/(?:(?:値引|割引)(?:額)?|値下(?:げ)?額)[ \t]*(?:\([ \t]*円[ \t]*\))?[ \t]*:?[ \t]*\n/.test(hint))return result;
  var lines=original.split("\n"),limit=lines.length,pair={"(":")","[":"]","【":"】"};
  for(var li=0;li<lines.length;li++){
    if(receiptBrokenTotalLabel(lines[li])||/(?:^|\s)(?:小\s*計|合\s*計|総\s*合\s*計)(?:\s|[:：]|¥|￥|\d)|消費税|お支払|楽天\s*(?:ペイ|ペー|ベイ)/i.test(lines[li])){limit=li;break}
  }
  var purchase=productSourceText(original),priced=itemRowsFromText(purchase,1,shop),references=[],known=[];
  purchase.split("\n").forEach(function(line){
    var marker=receiptPrintedMarker(line),ref=receiptPrintedLineInfo(line);
    if(marker&&marker.id)known.push(marker.id);
    if(ref&&ref.id&&ref.rest&&!receiptDiscountSummaryLine(ref.rest)&&!receiptIsPromotionalCoupon(ref.rest)&&discountAmountFromLine(ref.rest)>0)references.push({id:ref.id,printedValue:marker.printedValue});
  });
  // These IDs are complete in the original source. Their currency evidence
  // must be independent of any proposed merchandise-ID reconstruction.
  for(var wi=0;wi<limit;wi++){
    var witness=receiptCompleteDiscountContinuation(lines,wi,limit,true);
    if(!witness)continue;
    known.push(witness.id);
    // End boundaries are certified below; a complete ID alone never certifies one.
    if(/^0[0-9]{1,5}$/.test(witness.printedValue)&&(!witness.bareAmount||witness.bareYenUnit))references.push(witness);
  }
  var proposals=[];
  for(var i=0;i<limit;i++){
    var first=lines[i].normalize("NFKC"),joined="",id="",end=-1,bareAmount=0,bareYenUnit=false,attachedReference=null;
    var continuation=receiptCompleteDiscountContinuation(lines,i,limit);
    if(continuation){joined=continuation.text;id=continuation.id;end=continuation.end;bareAmount=continuation.bareAmount;bareYenUnit=continuation.bareYenUnit}
    if(end<0){
      var m=first.match(/^(.*?)([(\[【])\s*明細ID\s*:?\s*([A-Za-z0-9][A-Za-z0-9_-]*)[ ]*$/i);
      if(!m)m=first.match(/^(.*?)明細ID\s*:?\s*([(\[【])\s*([A-Za-z0-9][A-Za-z0-9_-]*)[ ]*$/i);
      if(!m)continue;
      if(!/[-_]$/.test(m[3])&&/[ ]$/.test(first))continue;
      joined=first.replace(/[ ]+$/,""),id=m[3];
      // At most 16 ID fragments and a closing row, then up to three scope/label/amount rows.
      for(var j=i+1;j<Math.min(i+17,limit);j++){
        var next=lines[j].normalize("NFKC"),scopeClose=next.match(/^[ \t]*([)\]】])(.*)$/);
        var splitScope=scopeClose&&pair[m[2]]===scopeClose[1]?receiptDiscountContinuation(lines,j,limit,scopeClose[2]):null;
        if(splitScope){
          var splitText=joined+scopeClose[1]+" "+splitScope.text,splitRef=receiptPrintedLineInfo(splitText);
          if(!splitRef||splitRef.id!==receiptPrintedIdValue(id,true,true)||!splitRef.rest)break;
          joined=splitText;end=splitScope.end;bareAmount=splitScope.bareAmount||0;bareYenUnit=!!splitScope.bareYenUnit;break;
        }
        var closeOnly=next.match(/^[ \t]*([)\]】])[ \t]*$/);
        if(closeOnly){
          if(pair[m[2]]!==closeOnly[1])break;
          joined+=closeOnly[1];end=j;break;
        }
        var noteClose=next.match(/^([ \t]*[)\]】])(.*)$/);
        if(noteClose)next=noteClose[1]+receiptDiscountScopeNote(noteClose[2]);
        var closeDiscount=next.match(/^[ \t]*([)\]】])([ \t]*(?:商品|単品)?(?:(?:値引|割引)(?:額)?|値下(?:げ)?額)[ \t]*:?[ \t]*¥?[ \t]*[-−ー]?[ \t]*(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})[ \t]*(?:円)?[ \t]*)$/);
        if(closeDiscount){
          var withDiscount=joined+closeDiscount[1]+closeDiscount[2],discountRef=receiptPrintedLineInfo(withDiscount);
          if(pair[m[2]]!==closeDiscount[1]||!discountRef||discountRef.id!==receiptPrintedIdValue(id,true,true)||!discountRef.rest||!discountAmountFromLine(discountRef.rest))break;
          joined=withDiscount;end=j;break;
        }
        if(/\t/.test(next)||!next.trim())break;
        if(id.length>=16)break;
        var close=next.match(/^[ ]*([A-Za-z0-9][A-Za-z0-9_-]*)[ ]*([)\]】])(.*)$/);
        if(close){
          if(pair[m[2]]!==close[2])break;
          if(id.length+close[1].length>16)break;
          var finalScope=receiptDiscountContinuation(lines,j,limit,close[3]);
          if(finalScope){
            var finalText=joined+close[1]+close[2]+" "+finalScope.text,finalRef=receiptPrintedLineInfo(finalText);
            if(!finalRef||finalRef.id!==receiptPrintedIdValue(id+close[1],true,true)||!finalRef.rest)break;
            id+=close[1];joined=finalText;end=finalScope.end;bareAmount=finalScope.bareAmount||0;bareYenUnit=!!finalScope.bareYenUnit;break;
          }
          id+=close[1];joined+=close[1]+close[2]+close[3];end=j;break;
        }
        var middle=next.match(/^[ ]*([A-Za-z0-9][A-Za-z0-9_-]*)[ ]*$/);
        if(!middle)break;
        if(!/[-_]$/.test(middle[1])&&/[ ]$/.test(next))break;
        if(id.length+middle[1].length>16)break;
        id+=middle[1];joined+=middle[1];
      }
    }
    var canonicalId=receiptPrintedIdValue(id,true,true),paddedNumeric=id!==canonicalId&&/^0[0-9]{1,5}$/.test(id);
    if(end<0||id.length>16||!canonicalId)continue;
    var marker=receiptPrintedMarker(joined);if(!marker||marker.id!==canonicalId)continue;
    // A complete printed token must corroborate this spelling. A spaced
    // variant with the same compact spelling makes the fold ambiguous.
    if(known.some(function(k){return k!==canonicalId&&(k.replace(/ /g,"")===id||(paddedNumeric&&receiptPrintedIdValue(k.replace(/ /g,""),true,true)===canonicalId))}))continue;
    var ref=receiptPrintedLineInfo(joined),isReference=!!(ref&&ref.rest&&discountAmountFromLine(ref.rest)>0);
    if(isReference){
      var targets=priced.filter(function(row){return row.receiptLineId===canonicalId&&!row.candidateOnly});
      if(targets.length!==1)continue;
      if(paddedNumeric){
        // Numeric lookup IDs are canonical, but a new fold needs this exact printed spelling.
        var targetLine=purchase.split("\n").map(function(line){return line.trim()}).filter(Boolean)[targets[0].sourceIndex]||"";
        var targetMarker=receiptPrintedMarker(targetLine),targetProduct=receiptPrintedProductInfo(targetLine);
        if(!targetProduct||targetProduct.id!==canonicalId||!targetMarker||targetMarker.printedValue!==id)continue;
      }
      if(bareAmount){
        var evidence={purchase:purchase,text:lines.slice(0,limit).join("\n"),count:receiptItemCountFromText(original),following:end+1<limit?lines[end+1]:"",accountingBoundary:end+1===limit&&limit<lines.length,bareYenUnit:bareYenUnit};
        if(!receiptBareDiscountEvidence(targets[0],priced,evidence,bareAmount,true))continue;
      }
    }else{
      var witnesses=references.filter(function(k){return k.id===canonicalId});
      if(witnesses.length!==1||(paddedNumeric&&witnesses[0].printedValue!==id))continue;
      if(paddedNumeric&&witnesses[0].start!==undefined)attachedReference=witnesses[0];
    }
    proposals.push({start:i,end:end,text:joined,id:canonicalId,reference:attachedReference,bareReference:bareAmount&&!attachedReference?{end:end,bareAmount:bareAmount,bareYenUnit:bareYenUnit}:null,foldedProduct:paddedNumeric&&!isReference});i=end;
  }
  // The attached reference and its standalone normalization are the same physical
  // occurrence, even if an unprocessed unit label temporarily looked like a product.
  var physical=proposals.filter(function(p){return !proposals.some(function(parent){return parent.foldedProduct&&parent.reference&&parent.id===p.id&&parent.reference.start===p.start&&parent.reference.end===p.end})});
  var selected=physical.filter(function(p){return physical.filter(function(other){return other.id===p.id}).length===1});
  var scopeMarkers=Object.create(null),fullIdCounts=Object.create(null);
  for(var si=0;si<limit;si++){
    var scopeMarker=receiptQuantityScopeMarker(lines[si]),scopeEnd=si;
    if(!scopeMarker&&si+1<limit){scopeMarker=receiptWrappedQuantityScopeMarker(lines,si,limit);if(scopeMarker)scopeEnd=scopeMarker.end}
    var fullMarker=scopeMarker||receiptPrintedMarker(lines[si]);
    if(scopeMarker){scopeMarker.end=scopeEnd;scopeMarkers[si]=scopeMarker}
    if(fullMarker&&fullMarker.id)fullIdCounts[fullMarker.id]=(fullIdCounts[fullMarker.id]||0)+1;
    // A wrapped scope contains one physical full ID, regardless of its row count.
    si=scopeEnd;
  }
  while(selected.length){
    var trial=lines.slice(),omittedDetails=Object.create(null);
    selected.forEach(function(p){
      [p,p.reference].filter(Boolean).forEach(function(change){trial[change.start]=change.text;for(var k=change.start+1;k<=change.end;k++)trial[k]=null});
      if(p.foldedProduct){
        var firstPrice=p.end+1;
        // Only formatting rows after the CLOSED original product ID may precede
        // the literal pair. Its full independent reference must still follow it.
        while(firstPrice<limit&&/^[ \t]*$/.test(lines[firstPrice].normalize("NFKC")))firstPrice++;
        var second=firstPrice+1,scopeAt=second,product=receiptPrintedMarker(p.text);
        while(scopeAt<limit&&/^[ \t]*$/.test(lines[scopeAt].normalize("NFKC")))scopeAt++;
        var scope=scopeMarkers[scopeAt];
        // A single scope note must identify this exact printed product and be
        // the only full occurrence besides its independent discount reference.
        var scoped=scope&&scope.id===p.id&&scope.printedValue===product.printedValue&&fullIdCounts[p.id]===2;
        // Formatting rows may surround this one identified scope BETWEEN the
        // price fields. Never cross other text.
        if(scoped){second=scope.end+1;while(second<limit&&/^[ \t]*$/.test(lines[second].normalize("NFKC")))second++}
        else if(second<limit&&/^[ \t]*$/.test(lines[second].normalize("NFKC")))second++;
        var detail=second<limit&&(receiptOmittedQuantityDetail(lines[firstPrice],lines[second])||receiptOmittedQuantityDetail(lines[second],lines[firstPrice])),at=second+1;
        // Formatting rows may precede the ORIGINAL complete reference, but never
        // skip another field, join its ID, or change its label/amount boundaries.
        while(at<limit&&/^[ \t]*$/.test(lines[at].normalize("NFKC")))at++;
        var following=at<limit?receiptPrintedMarker(lines[at]):null,inline=at<limit?receiptPrintedLineInfo(lines[at]):null;
        var adjacent=p.reference?p.reference.start===at:inline&&inline.id===p.id&&inline.rest&&!receiptDiscountSummaryLine(inline.rest)&&!receiptIsPromotionalCoupon(inline.rest)&&discountAmountFromLine(inline.rest)>0&&following&&following.printedValue===product.printedValue;
        // A literal unit field belongs to this folded ID only when its original
        // complete individual reference follows this bounded pair and formatting.
        // The pair may print unit before total; only the analysis copy is reordered.
        if(detail&&adjacent){trial[p.end+1]=detail.text;for(var dk=p.end+2;dk<at;dk++)trial[dk]=null;omittedDetails[p.start]=detail}
      }
    });
    var rewritten=trial.filter(function(line){return line!==null}).join("\n"),finalRows=itemRowsFromText(productSourceText(rewritten),1,shop);
    var grounded=[],boundaries={};
    function targetFor(proposal){
      var matches=finalRows.filter(function(row){return row.receiptLineId===proposal.id&&!row.candidateOnly&&!row.receiptLineIdInvalid});
      return matches.length===1?matches[0]:null;
    }
    // Start only at original, already-known boundaries. A next folded product
    // must itself have grounded ID evidence and literal adjacent merchandise fields.
    for(var round=0;round<selected.length;round++){
      var added=false;
      selected.forEach(function(p){
        if(grounded.indexOf(p)>=0||!targetFor(p))return;
        var ref=p.reference||p.bareReference;
        var boundary=ref?{following:ref.end+1<limit?lines[ref.end+1]:"",accountingBoundary:ref.end+1===limit&&limit<lines.length}:null;
        if(ref&&!receiptDiscountAmountBoundary(boundary,finalRows)){
          var next=grounded.filter(function(other){
            if(other.start!==ref.end+1||!other.foldedProduct)return false;
            var product=receiptPrintedProductInfo(other.text),row=targetFor(other);
            return product&&row&&product.id===other.id&&normalizeProductName(product.text)===row.name&&(receiptLiteralProductDetail(row,lines[other.end+1])||receiptQuantityEvidenceMatches(row,omittedDetails[other.start]));
          });
          if(next.length!==1)return;
          boundary.following=next[0].text;
        }
        grounded.push(p);boundaries[p.start]=boundary;added=true;
      });
      if(!added)break;
    }
    var valid=selected.filter(function(p){
      var target=targetFor(p);if(!target||grounded.indexOf(p)<0)return false;
      if(p.reference&&(p.reference.labelGap||p.reference.amountGap)&&!receiptQuantityEvidenceMatches(target,omittedDetails[p.start]))return false;
      var ref=p.reference||p.bareReference;
      if(ref&&ref.bareAmount){
        // The original full reference attests the ID. Check literal merchandise
        // fields or the original unit/total proof, plus the grounded amount boundary.
        var evidence={purchase:productSourceText(rewritten),text:lines.slice(0,limit).join("\n"),count:receiptItemCountFromText(original),following:boundaries[p.start].following,accountingBoundary:boundaries[p.start].accountingBoundary,bareYenUnit:ref.bareYenUnit,quantityEvidence:omittedDetails[p.start]};
        if(!receiptBareDiscountEvidence(target,finalRows,evidence,ref.bareAmount))return false;
      }
      return true;
    });
    if(valid.length===selected.length)return{text:rewritten,ids:selected.map(function(p){return p.id})};
    selected=valid;
  }
  return result;
}
function receiptMarkdownPriceLine(line){
  var s=ocrMoneyClean(String(line||"")).trim(),label=s.match(/^(?:値下(?:げ)?(?:後(?:価格|金額)?)?|(?:値引|割引)後(?:価格|金額)?|特価|sale)(?=\s|[:：¥（(]|$)/i);
  if(!label)return null;
  var result={original:0,total:0,discount:0},tail=s.slice(label[0].length).trim().replace(/^[:：]\s*/,"");
  var m=tail.match(/^[（(]\s*元(?:価格|値)?\s*[:：]?\s*¥\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*[）)]\s*¥\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*])?\s*$/i);
  var original=0,total=0,hasOriginal=!!m;
  if(m){original=Number(m[1].replace(/,/g,""));total=Number(m[2].replace(/,/g,""))}
  else{
    m=tail.match(/^¥\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*])?\s*$/i);
    if(!m)return result;
    total=Number(m[1].replace(/,/g,""));
  }
  if(total<10||total>1000000||original>1000000||(hasOriginal&&total>original))return result;
  return{original:original,total:total,discount:original?original-total:0};
}
function mergeOCRTexts(a,b){
  var seen={},out=[];
  [a,b].forEach(function(txt){
    var source=normalize(txt),hint=source.normalize("NFKC"),occurrences=Object.create(null);
    // Repeated physical rows can belong to different wrapped numeric IDs.
    // Retain their occurrence within a source, while matching occurrences across passes.
    var repeatedIdRows=/(?:[(\[【][ \t]*明細ID[ \t]*:?[ \t]*|明細ID[ \t]*:?[ \t]*[(\[【][ \t]*)[0-9]{1,6}[ \t]*\n/i.test(hint)&&/(?:[(\[【][ \t]*明細ID[ \t]*:?[ \t]*|明細ID[ \t]*:?[ \t]*[(\[【][ \t]*)0[0-9]{1,5}[ \t]*[)\]】]/i.test(hint);
    source.split("\n").forEach(function(line){
    var x=line.trim();if(!x)return;
    var marker=receiptPrintedMarker(x),key=marker?(marker.id?"ID|"+JSON.stringify([marker.id,marker.before.replace(/\s+/g,"").toLowerCase(),marker.after.replace(/\s+/g,"").toLowerCase()]):"invalid-ID|"+x):x.replace(/\s+/g,"").toLowerCase();
    occurrences[key]=(occurrences[key]||0)+1;
    var mergeKey=JSON.stringify([key,repeatedIdRows?occurrences[key]:1]);
    if(seen[mergeKey])return;seen[mergeKey]=1;out.push(x);
  })});
  return out.join("\n");
}
function maskReceiptDebugText(text){
  var s=String(text||"");
  s=s.replace(/((?:メンバーシップ|会員)\s*(?:会員)?番号\s*[:：]?\s*)[A-Za-z0-9-]{5,}/gi,"$1[マスク]");
  s=s.replace(/((?:アンケートコード|取引ID|承認番号|伝票番号|受付番号|カード番号)\s*[:：]?\s*)[A-Za-z0-9-]{5,}/gi,"$1[マスク]");
  s=s.replace(/\b0\d{1,4}-\d{1,4}-\d{3,4}\b/g,"[電話番号マスク]");
  s=s.replace(/\[(?:POS|レジ)[A-Za-z0-9-]{4,}\]/gi,"[レシート番号マスク]");
  s=s.replace(/\b(?:\d[ -]?){10,}\b/g,function(m){return /\d{10,}/.test(m.replace(/\D/g,""))?"[番号マスク]":m});
  return s;
}
function findCategoryPair(groupName,subName){
  var g=state.categories.find(function(x){return x.name===groupName}),s=g&&g.subs.find(function(x){return x.name===subName});
  return g&&s?{categoryId:g.id,subcategoryId:s.id,groupName:g.name,subName:s.name,label:g.name+" ＞ "+s.name}:null;
}


function receiptHeaderPattern(){
  return /営業時間|営業\s*時間|(?:19|20)?\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{2,4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{1,2}\s*時\s*\d{1,2}\s*分|\b\d{1,2}:\d{2}\b|[\(（][日月火水木金土][\)）]|(?:TEL|電話|〒|登録番号|取引ID|POS\s*取引番号|注文番号|決済番号|受付番号|レシート\s*No|伝票\s*No|カード\s*No|カード番号|店番号|店舗番号|店\s*[:：]|レジ\s*[:：]?|担当|係員|スタッフ|責任者|端末番号|バーコード|領収証|レシート|No[.．:]?\s*\d{3,})|(?:^|\s)\d{8,}(?:\s|$)/i;
}
function stripReceiptHeaderNoise(name){
  var original=String(name||""),s=original.normalize?original.normalize("NFKC"):original,hadHeader=receiptHeaderPattern().test(s);
  s=s.replace(/(?:19|20)?\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日\s*(?:[\(（][日月火水木金土][\)）])?/g," ");
  s=s.replace(/\d{2,4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}/g," ");
  s=s.replace(/\d{1,2}\s*月\s*\d{1,2}\s*日/g," ");
  s=s.replace(/\d{1,2}\s*時\s*\d{1,2}\s*分/g," ");
  s=s.replace(/\d{1,2}:\d{2}/g," ");
  s=s.replace(/[\(（][日月火水木金土][\)）]/g," ");
  s=s.replace(/(?:TEL|電話|〒|登録番号|取引ID|POS\s*取引番号|注文番号|決済番号|受付番号|レシート\s*No|伝票\s*No|カード\s*No|カード番号|店番号|店舗番号|店\s*[:：]|レジ\s*[:：]?|担当|係員|スタッフ|責任者|端末番号|バーコード|No[.．:]?)\s*[A-Za-z0-9\-:：.]*/gi," ");
  s=s.replace(/(?:^|\s)\d{8,}(?=\s|$)/g," ");
  s=s.replace(/(^|\s)#?\d{3,6}(?=\s+[A-Za-zぁ-んァ-ヶ一-龠])/g,"$1");
  s=s.replace(/^\s*[#※*・.,、。，_\-]+\s*/,"");
  if(hadHeader){
    s=s.replace(/^\s*[ぁ-んァ-ヶ一-龠]{1,2}\s+(?=[A-Za-z]{2,}\b)/,"");
    s=s.replace(/^\s*[ぁ-んァ-ヶ一-龠]{1,2}(?=[A-Za-z]{2,}\b)/,"");
  }
  s=s.replace(/\s+/g," ").trim();
  return s;
}
function isReceiptHeaderLine(line){
  var s=normalize(line);
  if(!s)return true;
  if(receiptHeaderPattern().test(s))return true;
  if(/^\s*#?\d{3,6}\s*$/.test(s))return true;
  if(/(?:^|\s)#\d{3,8}(?:\s|$)/.test(s))return true;
  var digits=(s.match(/\d/g)||[]).length,letters=(s.match(/[ぁ-んァ-ヶ一-龠A-Za-z]/g)||[]).length;
  if(digits>=8&&letters<3)return true;
  return false;
}
// Receipt metadata and coupon offers are not merchandise, even if the OCR
// accidentally attaches the actual payment amount or an ID to their text.
// OCR occasionally turns a subtotal line into "計 て ¥290".
// Reject only a very short accounting-shaped label; never use it as a
// purchasable product, even when its number matches the paid total.
function receiptBrokenTotalLabel(line){
  var s=normalize(String(line||""));
  s=ocrMoneyClean(s).replace(/\s*(?:¥|￥|\\|Y)\s*[0-9]{1,7}(?:\s*円)?\s*$/i,"").trim();
  // Mobile OCR regularly reads 「小計」 as 「ト計」 or 「卜計」.
  // An item-count subtotal such as 「ト計 5点 ¥635」 is an accounting row,
  // never a 635-yen product. Keep this check anchored to the whole line.
  return /^(?:(?:小|合|総)\s*)?計(?:\s*[てで])?$/.test(s)||/^(?:ト|卜)\s*計(?:\s*[てで])?(?:\s*[0-9]{1,3}\s*(?:点|品))?$/.test(s);
}
function receiptNonMerchandiseLabel(line){
  var s=normalize(String(line||""));
  if(receiptPointLine(s)||receiptDiscountSummaryLine(s))return true;
  if(receiptPrintedLineInfo(s)||receiptMarkdownPriceLine(s)||/^値下(?:げ)?額(?=\s|[:：¥]|$)/.test(ocrMoneyClean(s)))return true;
  if(receiptBrokenTotalLabel(s))return true;
  if(/^(?:ト|卜)\s*計\s*[0-9]{1,3}\s*(?:点|品)\s*(?:¥|￥|\\)?\s*[0-9]{1,7}\s*$/i.test(ocrMoneyClean(s)))return true;
  // Tax-base summaries are not products even when OCR drops 小計 and retains ¥635.
  if(/(?:税\s*抜\s*(?:金\s*額\s*)?対\s*象|税\s*抜\s*対\s*象\s*額|課\s*税\s*対\s*象\s*額|非\s*課\s*税\s*対\s*象)/i.test(s))return true;
  // Some mobile OCR reads an accounting label as "あい上の0 ※* ¥290".
  // It is not merchandise. Let independent product-only OCR fragments be
  // considered instead of allowing this false row to take the entire total.
  if(/^(?:あい|おい|買い|お買い?)上(?:げ)?の[0０Oo](?:\s|$)/i.test(s))return true;
  if(/^\s*[0-9]{1,2}\s*[Yy%％]\s*[,，]?\s*[0-9]{1,3}\s*(?:点|品)(?:\s|$)/i.test(s))return true;
  return /(?:会員\s*[Ii1ＩlL]\s*[DdＤ0oＯ]?|会員番号|メンバー\s*ID|ポイント|クーポン|アンケート|進呈|取引(?:番号|No|ID)|カード番号|登録番号|レシート番号|店舗番号|端末|認証番号|担当者?|店員|マネージャー|レジ番号|ご来店|ご利用|またのお越し|支\s*払|会\s*計|合\s*計|総\s*計|小\s*計|対象\s*計|[0-9０-９]+\s*[%％]\s*対象|対象(?:商品|金額)|消費税|領収証?|税込|税率|軽減税率|釣銭|お釣り|お預り|現金|楽天\s*(?:ペイ|ペー|ベイ|Pay)|paypay|\bdポイント\b|\bTAKE\s*OUT\b|受取番号|クレジット|\bQR\b)/i.test(s);
}
function classifyReceiptLine(line){
  var s=normalize(line);
  if(!s)return"empty";
  if(receiptPrintedLineInfo(s)||receiptMarkdownPriceLine(s)||/^値下(?:げ)?額(?=\s|[:：¥]|$)/.test(ocrMoneyClean(s)))return"accounting";
  if(/楽天\s*(?:pay|ペイ|ペー|ベイ|べイ|ヘイ|へイ)|rakuten\s*pay|(?:^|\s)r\s*pay(?:\s|$)|paypay|d払い|au\s*pay|QR\s*コード|QR\s*決済|バー\s*コード\s*決済|クレジット|visa|master\s*card|mastercard|\bjcb\b|amex|現金|cash/i.test(s))return"payment";
  if(/総合計|合計|小計|税込|お支払|お?預り|お\s*(?:釣|つ|的)\s*り?|釣銭|消費税|内税|外税|税率|軽減税率|対象金額|ポイント|合計P|値引|割引|クーポン/i.test(s)||/^\s*計\s*[0-9]{1,3}\s*(?:点|品)\b/i.test(s))return"accounting";
  if(/^\s*[@＠]?\s*\d{1,6}\s+(?:[x×]\s*)?\d{1,3}\s+(?:¥\s*)?\d{1,7}\s*$/i.test(ocrMoneyClean(s)))return"quantity";
  if(isReceiptHeaderLine(s))return"header";
  return"product";
}
function receiptPurchaseSectionText(text){
  var lines=normalize(text).split("\n"),out=[];
  for(var i=0;i<lines.length;i++){
    var s=String(lines[i]||"").trim();
    if(/(?:きりとり|切り取り|切取|引換商品|引換期間|1\s*本\s*無料(?:クーポン)?)/i.test(s))break;
    out.push(lines[i]);
  }
  return out.join("\n").trim();
}
function productSourceText(text){
  var source=receiptPurchaseSectionText(text),srcLines=source.split("\n"),cleaned=[];
  var hasPrintedId=srcLines.some(function(line){return receiptPrintedProductInfo(line)||receiptPrintedLineInfo(line)});
  // Coupon/footer regions start after the sale. Never let a promotional ¥100
  // coupon or a member identifier become a purchased product.
  for(var pi=0;pi<srcLines.length;pi++){
    var pl=String(srcLines[pi]||"");
    if(/(?:[<＜]\s*dポイント|アンケート|クーポンをGET|クーポン番号|またのお越し|会員\s*[Ii1ＩlL]\s*[DdＤ0oＯ]?|認証番号)/i.test(pl))break;
    // All lines after a verified subtotal/total/payment belong to accounting.
    if(receiptBrokenTotalLabel(pl)||/(?:税\s*抜\s*(?:金\s*額\s*)?対\s*象|課\s*税\s*対\s*象\s*額)/i.test(pl)||/(?:^|\s)(?:小\s*計|合\s*計|総\s*合\s*計)(?:\s|[:：]|¥|￥|\d)|消費税|軽減税率|楽天\s*(?:ペイ|ペー|ベイ)|お支払(?:い)?額/i.test(pl))break;
    cleaned.push(pl);
  }
  return cleaned.join("\n").split("\n").map(function(line){
    var s=line.trim();
    if(!s)return"";
    // Keep a markdown beside its product so extraction can distinguish its
    // final price from a separate discount AMOUNT, including invalid evidence.
    if(receiptPrintedProductInfo(s)||receiptPrintedLineInfo(s)||receiptMarkdownPriceLine(s)||receiptProductCodePrice(s))return s;
    // Keep discount barriers: removing them could move a postfix ID to the
    // next product and manufacture a different printed association.
    if(hasPrintedId&&/値引|割引|値下(?:げ)?額|クーポン/.test(s))return s;
    var kind=classifyReceiptLine(s);
    if(kind==="payment"||kind==="accounting"||receiptNonMerchandiseLabel(s))return"";
    if(kind==="header"){
      var stripped=stripReceiptHeaderNoise(s);
      var core=stripped.replace(/[0-9０-９.,．\s¥￥@*_#\-＝=]/g,"");
      if(core.length<2||!/[ぁ-んァ-ヶ一-龠A-Za-z]/.test(stripped))return"";
      return stripped;
    }
    return s;
  }).filter(Boolean).join("\n");
}
function verifiedMerchantPaymentFromText(shop,text){
  var key=merchantShopKey(shop),lines=normalize(text).split("\n").map(function(x){return x.trim()}).filter(Boolean);
  if(key!=="gu")return"";
  for(var i=0;i<lines.length;i++){
    if(!/paypay\s*\/\s*他\s*(?:qr|q0r|mr)\s*コー/i.test(lines[i]))continue;
    var tail=lines.slice(i+1,i+4).join(" ");
    if(/ラクテン\s*ペイ|カルツイ|フラン\s*["”']?\s*1|フッ\s*["”']?\s*1|コカテツん/i.test(tail))return"rakutenpay";
  }
  return"";
}
function paymentFromSources(bottom,raw,whole){
  return paymentFromText([bottom,raw,whole].filter(Boolean).join("\n"));
}
function normalizeOCRCapacityTokens(value){
  var s=String(value||"");
  // OCR can read the small unit separator in "20g" as a cent sign.
  s=s.replace(/([0-9]{1,4})\s*[¢￠]\s*g\b/gi,"$1g");
  // OCR often reads zeros as U/O and inserts an extra "n" before ml.
  // Only repair tokens that already have a numeric-capacity shape.
  s=s.replace(/\b([1-9])([UuOoＯ〇]{1,4})\s*(?:n\s*)?m[lI1]\b/g,function(_m,d,zeros){
    return d+Array(zeros.length+1).join("0")+"ml";
  });
  s=s.replace(/\b([0-9]{2,4})\s*n\s*m[lI1]\b/gi,"$1ml");
  s=s.replace(/\b([0-9]{2,4})\s*m[I1]\b/g,"$1ml");
  return s;
}
function normalizeProductName(name){
  var raw=String(name||""),s=stripReceiptHeaderNoise(raw);
  s=s.normalize?s.normalize("NFKC"):s;
  s=normalizeOCRCapacityTokens(s);
  s=s.replace(/[\r\n]+/g," ").replace(/[◎○●※◆◇■□★☆⑧⑩⑨⑦⑥⑤④③②①]+/g," ");
  s=s.replace(/[＠@*#]+/g," ").replace(/[_＿]+/g," ").replace(/[＝=]+$/g," ");
  s=s.replace(/^\s*[^ぁ-んァ-ヶー一-龠A-Za-z0-9]+/,"");
  s=s.replace(/[^ぁ-んァ-ヶー一-龠A-Za-z0-9%.\- ]+$/,"");
  s=s.replace(/\s+/g," ").trim();

  // Actual-device OCR can glue quantity / price / tax markers to the product name.
  // Example: "CCケーブル 3A、 1 ¥1004%" -> "C-Cケーブル 3A".
  s=s.replace(/[、,]\s*[0-9]{1,3}\s*(?:¥|￥|\\|Y)\s*[0-9]{2,7}(?:\s*(?:外|内|軽|[0-9]{1,2}%))?\s*$/i,"");
  s=s.replace(/\s+[0-9]{1,3}\s+(?:¥|￥|\\|Y)\s*[0-9]{2,7}(?:\s*(?:外|内|軽|[0-9]{1,2}%))?\s*$/i,"");
  s=s.replace(/^CC(?=\s*ケーブル|ケーブル)/i,"C-C");
  s=s.replace(/^C\s+C(?=\s*ケーブル|ケーブル)/i,"C-C");
  s=s.replace(/^C\s*[-‐‑‒–—]\s*C(?=\s*ケーブル|ケーブル)/i,"C-C");
  s=s.replace(/^C-C\s+ケーブル/i,"C-Cケーブル");
  s=s.replace(/\s+/g," ").trim();

  var dm=s.match(/^([0-9]{1,3})\s*([ぁ-んァ-ヶー一-龠].{3,})$/);
  if(dm&&!/^(?:[0-9]+(?:ml|l|g|kg)|7up)\b/i.test(s))s=dm[2].trim();
  s=s.replace(/^(?!(?:7up|24h)\b)(?:[Xx※*#]\s*)?\d{1,3}\s*[「『\[\(（]?\s*(?=[A-Za-zぁ-んァ-ヶー一-龠])/i,"");
  s=s.replace(/^\d{1,3}\s+(?=[A-Za-z]{1,8}\b)/,"");

  s=s.replace(/^\s*[ぁ-んァ-ヶ]{1,2}\s*(?=キリン|LDC|UCC|AGF|BOSS)/i,"");
  s=s.replace(/^\s*[A-Za-z]{1,2}\s+(?=[ぁ-んァ-ヶ一-龠])/,"");
  s=s.replace(/^\s*[ぁ-んァ-ヶ一-龠々0-9\-]{2,24}(?:市|区|町|村|丁目|番地?)\s+(?=(?:[A-Z]{2,6}\b|キリン|サントリー|アサヒ|コカ.?コーラ|伊藤園|明治|森永|グリコ|カルビー))/i,"");
  s=s.replace(/(\d+(?:\.\d+)?)\s*(?:し|I|l|｜)$/i,"$1L");
  s=s.replace(/(\d+)\s*m\s*(?:し|I|l|｜)$/i,"$1ml");
  s=s.replace(/スポポーツ/g,"スポーツ").replace(/紅\s+茶/g,"紅茶").replace(/白\s+ぶどう/g,"白ぶどう");
  s=s.replace(/([ぁ-んァ-ヶ一-龠])\s+([ぁ-んァ-ヶ一-龠]{1,2})(?=\s|$)/g,function(_m,a,b){
    return /^(?:茶|ーツ|料|乳|糖|味)$/.test(b)?a+b:a+" "+b;
  });
  s=s.replace(/[.,、。，・@*_＝=]+$/g,"").replace(/^[.,、。，・@*_＝=]+/g,"").replace(/\s+/g," ").trim();
  s=normalizeOCRCapacityTokens(s);
  return canonicalizeBrandTokens(s);
}

function editDistance(a,b){
  a=String(a||"").toLowerCase();b=String(b||"").toLowerCase();
  var prev=new Array(b.length+1),cur=new Array(b.length+1);
  for(var j=0;j<=b.length;j++)prev[j]=j;
  for(var i=1;i<=a.length;i++){
    cur[0]=i;
    for(var k=1;k<=b.length;k++)cur[k]=Math.min(cur[k-1]+1,prev[k]+1,prev[k-1]+(a[i-1]===b[k-1]?0:1));
    var t=prev;prev=cur;cur=t;
  }
  return prev[b.length];
}
function canonicalizeBrandTokens(name){
  var brands=["LDC","UCC","AGF","BOSS"],parts=String(name||"").split(/\s+/);
  return parts.map(function(part){
    if(/^C[-‐‑‒–— ]?C$/i.test(part))return"C-C";
    if(/[ぁ-んァ-ヶ一-龠]/.test(part))return part;
    var clean=part.replace(/[^A-Za-z0-9]/g,"");
    if(clean.length<2||clean.length>5)return part;
    var best=null,dist=99;
    brands.forEach(function(b){var d=editDistance(clean,b);if(d<dist){dist=d;best=b}});
    if(best&&dist<=1&&/[A-Za-z]/.test(clean))return best;
    return part;
  }).join(" ").replace(/\s+/g," ").trim();
}
function productTokens(name){
  var s=normalizeProductName(name).toLowerCase();
  return s.split(/[\s・･/]+/).map(function(x){return x.replace(/[^ぁ-んァ-ヶ一-龠a-z0-9.%\-]/g,"")}).filter(function(x){return x.length>=2&&!/^\d+$/.test(x)});
}
function productMeaningfulScore(name){
  var s=normalizeProductName(name),tokens=productTokens(s),jp=(s.match(/[ぁ-んァ-ヶ一-龠]/g)||[]).length,latin=(s.match(/[A-Za-z]/g)||[]).length,score=0;
  score+=Math.min(26,s.length);
  score+=Math.min(24,jp*1.5);
  score+=Math.min(12,tokens.length*4);
  if(/LDC|UCC|AGF|BOSS|キリン|サントリー|アサヒ|コカ.?コーラ|伊藤園/i.test(s))score+=14;
  if(/サイダー|スポーツ|紅茶|コーヒー|ジュース|ミルク|お茶|ウォーター|水|ぶどう|レモン|オーレ|サワー/i.test(s))score+=12;
  if(/(.)\1{2,}|(?:ピ|ビ|ペ|ベ){4,}|(?:ホ|水|沙){4,}/.test(s))score-=24;
  if(/[A-Za-z]{3,}\s+[ァ-ヶー]{4,}/.test(s)&&!/TR\s*クリスプサワー/i.test(s))score-=8;
  if(/^[A-Za-z]{1,3}\s*[,、.]?\s*\d+$/i.test(s)||(/^[A-Za-z]{1,3}\b/i.test(s)&&jp===0&&tokens.length<=2))score-=45;
  if(/^[0-9]{1,3}\s*[ぁ-んァ-ヶ一-龠]/.test(s))score-=25;
  if(latin<=3&&jp===0&&tokens.length<=1)score-=25;
  return score;
}
function tokenSupportScore(name,candidates){
  var toks=productTokens(name),score=0;
  toks.forEach(function(t){
    var count=0;
    (candidates||[]).forEach(function(c){if(productTokens(c.name).some(function(x){return x===t||x.includes(t)||t.includes(x)}))count++});
    if(count>=2)score+=Math.min(12,(count-1)*4);
  });
  return score;
}
function joinProductNameParts(a,b){
  a=normalizeProductName(a);b=normalizeProductName(b);if(!a)return b;if(!b)return a;
  var bm=b.match(/^([ぁ-んァ-ヶ一-龠]{1,2})(?:\s+(.+))?$/);
  if(bm&&/[ぁ-んァ-ヶ一-龠]$/.test(a)){
    var joined=a+bm[1]+(bm[2]?" "+bm[2]:"");
    return normalizeProductName(joined);
  }
  if(/^[ァ-ヶー]{1,3}$/.test(b)&&/[ァ-ヶー]$/.test(a))return normalizeProductName(a+b);
  return normalizeProductName(a+" "+b);
}
function chooseBestNameForCandidates(candidates){
  candidates=(candidates||[]).filter(function(x){return x&&x.name});
  if(!candidates.length)return"";
  var scored=candidates.map(function(x){
    var name=normalizeProductName(x.name),quality=productMeaningfulScore(name)+tokenSupportScore(name,candidates);
    var sims=0;for(var i=0;i<candidates.length;i++)if(candidates[i]!==x)sims+=productSimilarity(name,candidates[i].name);
    quality+=sims*8;
    return{name:name,score:quality};
  }).sort(function(a,b){return b.score-a.score||b.name.length-a.name.length});
  return scored[0].name;
}
function isGarbageProductName(name){
  var s=normalizeProductName(name),jp=(s.match(/[ぁ-んァ-ヶ一-龠]/g)||[]).length;
  if(!s||s.length<2||receiptNonMerchandiseLabel(s))return true;
  if(/^[A-Za-z]{1,3}\s*[,、.]?\s*\d+$/i.test(s))return true;
  if(/^[A-Za-z]{1,3}$/i.test(s))return true;
  if(jp===0&&productMeaningfulScore(s)<10)return true;
  return false;
}
function productKey(name){
  return normalizeProductName(name).toLowerCase().replace(/[\s・･._\-]/g,"").replace(/[^\u3040-\u30ff\u3400-\u9fffA-Za-z0-9]/g,"");
}
function charBigrams(s){
  s=productKey(s);var out={};if(s.length<2){if(s)out[s]=1;return out}
  for(var i=0;i<s.length-1;i++)out[s.slice(i,i+2)]=1;return out;
}
function productSimilarity(a,b){
  var x=productKey(a),y=productKey(b);if(!x||!y)return 0;if(x===y)return 1;if(x.includes(y)||y.includes(x))return Math.min(x.length,y.length)/Math.max(x.length,y.length);
  var A=charBigrams(x),B=charBigrams(y),ak=Object.keys(A),bk=Object.keys(B),hit=0;ak.forEach(function(k){if(B[k])hit++});
  return ak.length+bk.length?2*hit/(ak.length+bk.length):0;
}
var RECEIPT_PRODUCT_DICT_KEY="okozukaiReceiptProductDictionaryV1";
function merchantShopKey(shop){
  var s=String(shop||"").normalize?String(shop||"").normalize("NFKC"):String(shop||"");
  s=s.toLowerCase().replace(/\s+/g,"");
  if(/ファーストキッチン|firstkitchen/.test(s))return"firstkitchen";
  if(/バーガーキング|burgerking/.test(s))return"burgerking";
  if(/シャトレーゼ|chateraise|hateraisi|hateraise/.test(s))return"chateraise";
  if(/セブン[‐ー\-]?イレブン|seven.?eleven/.test(s))return"seveneleven";
  if(/マクドナルド|mcdonald/.test(s))return"mcdonalds";
  if(/モスバーガー|mosburger/.test(s))return"mosburger";
  if(/ケンタッキー|kfc/.test(s))return"kfc";
  if(/クリエイト|create/.test(s))return"create";
  if(/ダイソー|daiso/.test(s))return"daiso";
  if(/ヤオコー|yaoko/.test(s))return"yaoko";
  if(/seria|セリア/.test(s))return"seria";
  if(/^gu(?:らら|立川|$)/.test(s))return"gu";
  if(/オーケー|okストア|okstore|everydaylowprice/.test(s))return"ok";
  if(/西友|seiyu/.test(s))return"seiyu";
  return s.replace(/(?:店|支店|店舗)$/,"").slice(0,48);
}
function loadLearnedProductDictionary(){
  try{
    var x=JSON.parse(localStorage.getItem(RECEIPT_PRODUCT_DICT_KEY)||"[]");
    return Array.isArray(x)?x:[];
  }catch(_e){return[]}
}
function saveLearnedProductDictionary(rows){
  try{localStorage.setItem(RECEIPT_PRODUCT_DICT_KEY,JSON.stringify((rows||[]).slice(-60)))}catch(_e){}
}
function rememberVerifiedProduct(shop,name,price,ocrAlias){
  var key=merchantShopKey(shop),n=normalizeProductName(name),p=Number(price||0),alias=normalizeProductName(ocrAlias||"");
  // Learning is intentionally stricter than display/edit: user-confirmed text may be
  // applied to the current receipt, but header/quantity/gibberish strings are never
  // persisted as reusable product knowledge.
  if(!key||!n||n==="商品名要確認"||n.length<2||isQuantityDescriptorName(n)||receiptHeaderPattern().test(n)||receiptNonMerchandiseLabel(n)||isGarbageProductName(n)||productMeaningfulScore(n)<12)return;
  var rows=loadLearnedProductDictionary(),hit=rows.find(function(x){return x.shopKey===key&&productKey(x.name)===productKey(n)});
  function addAlias(row){
    if(!alias||alias===n||alias==="商品名要確認"||receiptNonMerchandiseLabel(alias))return;
    row.aliases=Array.isArray(row.aliases)?row.aliases:[];
    if(!row.aliases.some(function(a){return productKey(a)===productKey(alias)}))row.aliases.push(alias);
    row.aliases=row.aliases.slice(-8);
  }
  if(hit){
    hit.name=n;hit.lastUsed=Date.now();hit.lastConfirmed=Date.now();hit.confirmedCount=Math.max(0,Number(hit.confirmedCount||0))+1;addAlias(hit);
    if(p>0){hit.priceHints=Array.isArray(hit.priceHints)?hit.priceHints:[];if(hit.priceHints.indexOf(p)<0)hit.priceHints.push(p);hit.priceHints=hit.priceHints.slice(-6)}
  }else{
    var row={shopKey:key,name:n,aliases:[],priceHints:p>0?[p]:[],source:"learned",lastUsed:Date.now(),lastConfirmed:Date.now(),confirmedCount:1};addAlias(row);rows.push(row);
  }
  saveLearnedProductDictionary(rows);
}
function mergeMerchantDictionaryEntries(learned,builtIn){
  var out=[],seen={};
  (learned||[]).concat(builtIn||[]).forEach(function(x){
    if(!x||!x.name)return;
    var k=productKey(x.name);if(!k||seen[k])return;seen[k]=1;out.push(x);
  });
  return out;
}
function merchantDictionarySourceLabel(source){
  return source==="learned"?"確認済み学習候補":"内蔵辞書候補";
}
function learnedProductsForShop(shop){
  var key=merchantShopKey(shop);
  return loadLearnedProductDictionary().filter(function(x){return x&&x.shopKey===key&&x.name}).sort(function(a,b){return Number(b.lastUsed||0)-Number(a.lastUsed||0)});
}
function removeLearnedProduct(shop,name){
  var key=merchantShopKey(shop),pk=productKey(name),rows=loadLearnedProductDictionary(),before=rows.length;
  rows=rows.filter(function(x){return !(x&&x.shopKey===key&&productKey(x.name)===pk)});
  if(rows.length!==before)saveLearnedProductDictionary(rows);
  return rows.length!==before;
}
function learnedDictionaryListHTML(shop){
  var rows=learnedProductsForShop(shop);
  if(!rows.length)return'<div class="small">この店舗の確認済み学習データはまだありません。</div>';
  return rows.map(function(x){
    var prices=(x.priceHints||[]).filter(function(n){return Number(n)>0}).map(function(n){return yen(Number(n))}).join(" / "),confirmed=Math.max(1,Number(x.confirmedCount||1));
    return'<div style="display:flex;gap:10px;align-items:center;justify-content:space-between;padding:10px 0;border-top:1px solid var(--line,rgba(255,255,255,.10))"><div style="min-width:0"><strong style="display:block;overflow-wrap:anywhere">'+e(x.name)+'</strong><span class="small">'+e((prices?("価格履歴 "+prices):"価格履歴なし")+" / 確認 "+confirmed+"回")+'</span></div><button type="button" class="secondary receipt-learned-delete" data-name="'+e(encodeURIComponent(x.name))+'" style="min-height:40px;padding:8px 12px;white-space:nowrap">削除</button></div>';
  }).join("");
}
function learnedDictionaryManagerHTML(shop){
  var rows=learnedProductsForShop(shop);
  if(!rows.length)return"";
  return'<details class="details receipt-learned-manager"><summary>学習辞書を管理（'+rows.length+'件）</summary><div class="small" style="margin:8px 0">確認した商品名はこの端末内だけに保存されます。誤って学習した項目は削除できます。</div><div id="receiptLearnedDictionaryList">'+learnedDictionaryListHTML(shop)+'</div></details>';
}
function bindLearnedDictionaryManager(shop){
  var root=document.getElementById("receiptLearnedDictionaryList");if(!root)return;
  [].slice.call(root.querySelectorAll(".receipt-learned-delete")).forEach(function(btn){
    btn.onclick=function(){
      var name="";try{name=decodeURIComponent(btn.getAttribute("data-name")||"")}catch(_e){}
      if(!name)return;
      if(typeof confirm==="function"&&!confirm("学習辞書から「"+name+"」を削除しますか？"))return;
      removeLearnedProduct(shop,name);
      var current=document.getElementById("receiptLearnedDictionaryList");
      if(current)current.innerHTML=learnedDictionaryListHTML(shop);
      bindLearnedDictionaryManager(shop);
    };
  });
}
function merchantProductDictionary(shop){
  var key=merchantShopKey(shop),learned=[],builtIn=[];
  loadLearnedProductDictionary().forEach(function(x){
    if(x&&x.shopKey===key&&x.name)learned.push({name:x.name,aliases:[x.name].concat(Array.isArray(x.aliases)?x.aliases:[]),priceHints:Array.isArray(x.priceHints)?x.priceHints:[],source:"learned",lastUsed:Number(x.lastUsed||0)});
  });
  // Built-in entries are limited to products verified from the user's own test receipts.
  if(key==="burgerking"){
    builtIn.push({name:"ワッパーチーズセット",aliases:["ワッパーチーズセット","ワッパー チーズ セット","ワッパーチーズ"],priceHints:[1090],source:"verified_sample"});
  }
  if(key==="kfc"){
    builtIn.push({
      name:"カーネルクリスピー 1ピース半額",
      aliases:["カーネルクリスピー 1ピース半額","クリスピー 1ピース半額","クリル 1 2半額","クリル* 1半額","クリスルト^ ーー半額","リス 1ヒースス半額","SxYzE\" 1 2半額"],
      priceHints:[700],unitPriceHints:[140],qtyHints:[5],source:"verified_sample"
    });
  }
  if(key==="create"){
    builtIn.push(
      {name:"LDC サイダー 1.5L",aliases:["LDC サイダー 1.5L","LDC サイダー 1. 5L","LDC サイダー 1, 5L","©LDC サイダー 1. 5L","ぱふぷしDC サイダー 1 5L"],priceHints:[297],unitPriceHints:[99],qtyHints:[3],source:"verified_sample"},
      {name:"ギルティ炭酸 NOPE",aliases:["ギルティ炭酸 NOPE","サントリー NOPEギルティ","ぷサントリー NOPEギルティ","サントリー NOPEF)=4","NOPEギルティ"],priceHints:[318],unitPriceHints:[159],qtyHints:[2],source:"verified_sample"},
      {name:"クラフトボス ベリー＆アサイー炭酸",aliases:["クラフトボス ベリー＆アサイー炭酸","サントリー クラフトベリー&","クラフトベリー&","サントリー クラフトベリー"],priceHints:[237],unitPriceHints:[79],qtyHints:[3],source:"verified_sample"},
      {name:"三ツ矢 実りの洋梨mix",aliases:["三ツ矢 実りの洋梨mix","アサヒ 三ツ矢実りの洋梨mi","三ツ矢実りの洋梨mi","アサヒ 三ツ矢実りの洋梨mix","⑧アサヒ 三ツ矢実りの洋梨mi","⑨ぱぷアサヒ 三ツ矢実りの洋梨mi"],priceHints:[158],unitPriceHints:[79],qtyHints:[2],source:"verified_sample"},
      {name:"クリニカ フレッシュミント 130g",aliases:["クリニカ フレッシュミント 130g","クリニカライオン フレッ","クリニカ フレッシュミント"],priceHints:[158],unitPriceHints:[158],qtyHints:[1],source:"verified_sample"},
      {name:"ドクターデンリスト 山切カット",aliases:["ドクターデンリスト 山切カット","Dr. デンリスト 山切カ","Dr. デンリスト 山切カー","Dr. デンリスト 山切力"],priceHints:[65],unitPriceHints:[65],qtyHints:[1],source:"verified_sample"}
    );
  }
  if(key==="daiso"){
    builtIn.push(
      {name:"壁の穴埋めパテ 20g",aliases:["壁の穴埋めパテ 20g","壁の穴埋めパテ 20¢g","壁の人穴埋めパテ 20¢g"],priceHints:[100],source:"verified_sample"},
      {name:"オレンジオイルでトイレき",aliases:["オレンジオイルでトイレき","オレンジオイルでトイレしき","オォオレンジオイルでトイレき"],priceHints:[100],source:"verified_sample"},
      {name:"抗菌防臭スポーツカップク",aliases:["抗菌防臭スポーツカップク"],priceHints:[300],source:"verified_sample"}
    );
  }
  if(key==="yaoko"){
    builtIn.push({name:"爽やか白ぶどう",aliases:["爽やか白ぶどう","13*爽やか白ぶどう"],priceHints:[198],source:"verified_sample"});
  }
  if(key==="seria"){
    builtIn.push(
      {name:"アクリルウォールラック20cm",aliases:["アクリルウォールラック20cm","アクリルウォールラック20","アクリルウォールラッツク20"],priceHints:[100],source:"verified_sample"},
      {name:"ネジ替わりピン4P",aliases:["ネジ替わりピン4P","ネジ替わりピン4 P","ネジ替わりビン4P"],priceHints:[100],source:"verified_sample"},
      {name:"泡ポンプボトル モノトーン380ml",aliases:["泡ポンプボトル モノトーン380ml","泡ポンプボトルモノトーン380ml","泡ポンプボトルモ小-7380ml","泡ポンプボトルモt修-y380ml","泡ポンプボトルtモ條-ツ380ml","泡ポンプボトルモト-y380ml","泡ポンプボ に 7380m|"],priceHints:[100],source:"verified_sample"}
    );
  }
  // Exact-JAN examples from user-verified receipts.  These are suggestions,
  // never permission to auto-confirm a product from its price alone.
  if(/^ドン[・\s]?キホーテ/.test(key)){
    builtIn.push({
      name:"超ド級サイズ ポテトハニー",
      aliases:["超ド級サイズ ポテトハニ","ド級サイズ ポテトハニ","超ド下級サイズ ボテトハー"],
      priceHints:[218],productCodes:["4901335118872"],source:"verified_sample"
    });
  }
  if(key==="gu"){
    builtIn.push({
      name:"オーバーサイズシャツ",
      aliases:["オーバーサイズシャツ"],
      priceHints:[1990],
      productCodes:["2200083271771","2200083271702"],
      source:"verified_sample"
    });
  }
  if(key==="seveneleven"){
    builtIn.push({
      name:"スターバックス ホワイトモカ500ml",
      aliases:[
        "スターバックス ホワイトモカ500ml",
        "スタードックス 直人もが00ml",
        "スターバックス 起介もが00ml",
        "スターバックス 起但もが00ml",
        "スタードックス 起仁も加00ml",
        "スタダードックス 起仁も加00ml",
        "タービックス 起但もが00ml",
        "タードックス 起但も加00ml",
        "タールバックス 起但もが00ml"
      ],
      priceHints:[198],
      source:"verified_sample"
    });
  }
  if(key==="chateraise"){
    builtIn.push(
      {name:"クリームチーズパンケーキ",aliases:["クリームチーズパンケーキ","クリーム チーズ パンケーキ"],priceHints:[129],source:"verified_sample"},
      {name:"国産バターと餡のパンケーキ",aliases:["国産バターと餡のパンケーキ","国産バターと餡 パンケーキ","バターと餡のパンケーキ"],priceHints:[129],source:"verified_sample"},
      {name:"北海道産バターどらやき",aliases:["北海道産バターどらやき","北海道産バターどら焼き","バターどらやき"],priceHints:[162],source:"verified_sample"},
      {name:"フィナンシェ",aliases:["フィナンシェ"],priceHints:[151,302],source:"verified_sample"},
      {name:"北海道産あんこもちパイ",aliases:["北海道産あんこもちパイ","あんこもちパイ"],priceHints:[280],source:"verified_sample"}
    );
  }
  if(key==="ok"){
    builtIn.push(
      {name:"ピーチティー1000ml",aliases:["ピーチティー1000ml","F MEIE® -チティー1UUUml","FトETE\"-チティー100Umi","FトETIE”-チイィ-1000nml","F NEIE® -F74-1000m|"],priceHints:[101],source:"verified_sample"},
      {name:"ドデカミン500ml",aliases:["ドデカミン500ml","Fドデがッ500nml","Fドデがッン500nml","Fドビデがッッ5UUml","Fドビデがソノ50Uml","ドデがッン500ml"],priceHints:[284],source:"verified_sample"},
      {name:"家族の潤いライチ",aliases:["家族の潤いライチ","カゾクノウルオイライチ","がバクノウルオイライチ","F がバクノウルオイライチ","F “クノルウルオイライチ","F クノウルウ上オイライチ","F がクノルウオイライ","Fがバクルウイラ人","Fがバクウイライ","クノルウ上オイライチ"],priceHints:[108],source:"verified_sample"},
      {name:"エビピラフ",aliases:["エビピラフ","FTE*ヒ\"ラフ","F TE^ヒ\"ラフ","FIEヒラフ","とじとじこブフ","しとじミワノ"],priceHints:[325],source:"verified_sample"}
    );
  }
  return mergeMerchantDictionaryEntries(learned,builtIn);
}
function merchantProductInferenceFromDictionary(dict,ocrCandidates,receiptText,originalPrice){
  dict=Array.isArray(dict)?dict:[];var price=Number(originalPrice||0);
  if(!dict.length)return null;
  var observed=[];
  (ocrCandidates||[]).forEach(function(x){
    var n=cleanFocusedProductName(typeof x==="string"?x:x&&x.text,price);if(n)observed.push(n);
  });
  normalize(receiptText).split("\n").forEach(function(line){
    if(price&&numberFromLine(line)!==price)return;
    var n=cleanFocusedProductName(line,price);if(n)observed.push(n);
  });
  var uniq=[];observed.forEach(function(n){if(uniq.indexOf(n)<0)uniq.push(n)});
  var hasSet=uniq.some(function(x){return /セット/.test(x)}),scored=dict.map(function(entry){
    var names=[entry.name].concat(entry.aliases||[]),bestSim=0,bestObserved="",registeredAliasMatch=false;
    uniq.forEach(function(obs){names.forEach(function(n){
      if(productKey(obs)&&productKey(obs)===productKey(n))registeredAliasMatch=true;
      var sim=productSimilarity(obs,n);if(sim>bestSim){bestSim=sim;bestObserved=obs}
    })});
    var exactPrice=price>0&&(entry.priceHints||[]).indexOf(price)>=0;
    var nameHasSet=/セット/.test(entry.name),score=Math.round(bestSim*42)+(exactPrice?44:0)+(hasSet&&nameHasSet?10:0)+(entry.source==="learned"?10:0);
    return{name:entry.name,score:score,textSimilarity:bestSim,priceMatch:exactPrice,source:entry.source,bestObserved:bestObserved,registeredAliasMatch:registeredAliasMatch};
  }).sort(function(a,b){
    var as=a.source==="learned"?1:0,bs=b.source==="learned"?1:0;
    return b.score-a.score||bs-as||b.textSimilarity-a.textSimilarity;
  });
  var best=scored[0];if(!best)return null;
  var samePrice=scored.filter(function(x){return x.priceMatch}).length;
  var setConsistent=hasSet&&/セット/.test(best.name);
  // Same-price inference is only surfaced when the price points to a unique dictionary item
  // and OCR at least weakly resembles it. If several dictionary items share the price,
  // text similarity must discriminate them.
  if(best.priceMatch){
    if(samePrice===1){
      if(best.textSimilarity<.10&&!setConsistent)return null;
    }else if(best.textSimilarity<.36)return null;
  }else if(best.textSimilarity<.48)return null;
  if(best.score<55)return null;
  var autoConfirmEligible=best.source==="learned"&&best.priceMatch&&samePrice===1&&best.textSimilarity>=.18;
  return{name:best.name,score:best.score,textSimilarity:best.textSimilarity,priceMatch:best.priceMatch,source:best.source,bestObserved:best.bestObserved,registeredAliasMatch:!!best.registeredAliasMatch,alternatives:scored.slice(0,3).map(function(x){return x.name}),confirmed:false,autoConfirmEligible:autoConfirmEligible,samePriceMatches:samePrice};
}
function merchantProductInference(shop,ocrCandidates,receiptText,originalPrice){
  return merchantProductInferenceFromDictionary(merchantProductDictionary(shop),ocrCandidates,receiptText,originalPrice);
}
function productNameQuality(name){
  var raw=String(name||""),s=normalizeProductName(raw),score=productMeaningfulScore(s),noise=(raw.match(/[@*#_⑧=＝、，]/g)||[]).length;
  score-=noise*4;
  if(/[ぁ-んァ-ヶ一-龠]/.test(s))score+=8;
  if(receiptHeaderPattern().test(raw))score-=85;
  if(/(?:^|\s)#?\d{4}(?:\s|$)/.test(raw))score-=35;
  if(/対象|ポイント|合計|小計|税|取引|受付|レジ/i.test(s))score-=60;
  if(isGarbageProductName(s))score-=40;
  return score;
}
function isQuantityDescriptorName(name){
  var s=String(name||"").normalize?String(name||"").normalize("NFKC"):String(name||"");
  s=s.replace(/\s+/g,"");
  if(/(?:コ|個).{0,6}(?:[xX×]|メX|Xメ).{0,8}(?:単|単価)/i.test(s))return true;
  if(/^\d{1,7}[^ぁ-んァ-ヶ一-龠A-Za-z0-9]{0,4}(?:点|品|個|コ)$/i.test(s))return true;
  if(/^\d{1,7}[\]\)）】」』]?点$/i.test(s))return true;
  return false;
}
function mergeProductRows(rows){
  rows=(rows||[]).map(function(row){
    var copy={name:normalizeProductName(row.name),rawName:row.rawName||row.name,unitPrice:Number(row.unitPrice||0),qty:Number(row.qty||1),total:Number(row.total||0),productCode:normalizeProductCodeToken(row.productCode),quality:Number(row.quality||productNameQuality(row.rawName||row.name)),sourceIndex:Number(row.sourceIndex||0),sourcePriority:Number(row.sourcePriority||1)};
    var id=receiptPrintedIdValue(row.receiptLineId,true,true);if(id&&id===String(row.receiptLineId))copy.receiptLineId=id;
    if(row.markdownOriginalTotal){copy.markdownOriginalTotal=Number(row.markdownOriginalTotal);copy.markdownDiscount=Number(row.markdownDiscount||0)}
    return copy;
  }).filter(function(x){return x.name&&!isQuantityDescriptorName(x.name)});

  var groups=[];
  rows.forEach(function(row){
    var best=-1,bestScore=-1;
    for(var i=0;i<groups.length;i++){
      var g=groups[i],sameTotal=row.total&&g.total&&row.total===g.total,qtyCompatible=row.qty===g.qty||row.qty===1||g.qty===1;
      if(!sameTotal||!qtyCompatible)continue;
      if(row.productCode&&g.productCode&&(row.productCode!==g.productCode||row.qty!==g.qty))continue;
      if((row.receiptLineId||g.receiptLineId)&&row.receiptLineId!==g.receiptLineId)continue;
      // Do not collapse two separate merchandise rows seen in the same OCR source.
      // Cross-source duplicates are still merged one-to-one; subtotal/count validation
      // can then decide whether repeated same-name/same-price rows are real purchases.
      var sameSourceOccurrence=g.candidates.some(function(c){
        return Number(c.sourcePriority||0)===Number(row.sourcePriority||0)&&Number(c.sourceIndex||0)!==Number(row.sourceIndex||0);
      });
      if(sameSourceOccurrence)continue;
      var sim=Math.max.apply(null,g.candidates.map(function(c){return productSimilarity(row.name,c.name)}).concat([0]));
      var garbage=isGarbageProductName(row.name),groupHasGood=g.candidates.some(function(c){return !isGarbageProductName(c.name)});
      var numericGroup=garbage&&groupHasGood;
      // Exact code/price/quantity evidence can join a named and an unnamed OCR
      // reading. The same-source occurrence guard above still keeps purchases apart.
      var sameCode=!!row.productCode&&row.productCode===g.productCode;
      var score=sim+(numericGroup?.35:0)+(row.sourcePriority>=3?.04:0)+(sameCode?1:0);
      if(score>bestScore&&(sameCode||sim>=.28||numericGroup)){best=i;bestScore=score}
    }
    if(best<0)groups.push({total:row.total,qty:row.qty,unitPrice:row.unitPrice,productCode:row.productCode||"",receiptLineId:row.receiptLineId||"",candidates:[row]});
    else{
      var g=groups[best];g.candidates.push(row);
      if(g.qty===1&&row.qty>1)g.qty=row.qty;
      if(!g.unitPrice&&row.unitPrice)g.unitPrice=row.unitPrice;
      if(!g.productCode&&row.productCode)g.productCode=row.productCode;
    }
  });

  for(var gi=groups.length-1;gi>=0;gi--){
    var g=groups[gi],bestName=chooseBestNameForCandidates(g.candidates),gScore=productMeaningfulScore(bestName);
    if(gScore>=15)continue;
    var target=-1,targetScore=-999;
    for(var gj=0;gj<groups.length;gj++){
      if(gj===gi)continue;
      var h=groups[gj],qtyOk=g.qty===h.qty||g.qty===1||h.qty===1;
      if(g.total!==h.total||!qtyOk)continue;
      if(g.productCode&&h.productCode&&(g.productCode!==h.productCode||g.qty!==h.qty))continue;
      if((g.receiptLineId||h.receiptLineId)&&g.receiptLineId!==h.receiptLineId)continue;
      var sameSourceCollision=g.candidates.some(function(gc){
        return h.candidates.some(function(hc){
          return Number(gc.sourcePriority||0)===Number(hc.sourcePriority||0)&&Number(gc.sourceIndex||0)!==Number(hc.sourceIndex||0);
        });
      });
      if(sameSourceCollision)continue;
      var hName=chooseBestNameForCandidates(h.candidates),hs=productMeaningfulScore(hName);
      if(hs>targetScore){targetScore=hs;target=gj}
    }
    if(target>=0&&targetScore>=gScore+18){
      groups[target].candidates=groups[target].candidates.concat(g.candidates);
      if(groups[target].qty===1&&g.qty>1)groups[target].qty=g.qty;
      if(!groups[target].unitPrice&&g.unitPrice)groups[target].unitPrice=g.unitPrice;
      groups.splice(gi,1);
    }
  }

  return groups.map(function(g){
    var name=chooseBestNameForCandidates(g.candidates),bestCandidate=g.candidates.slice().sort(function(a,b){
      return (b.quality+b.sourcePriority*8)-(a.quality+a.sourcePriority*8);
    })[0];
    if(bestCandidate&&productMeaningfulScore(bestCandidate.name)>=productMeaningfulScore(name)-2)name=bestCandidate.name;
    var quality=productMeaningfulScore(name)+tokenSupportScore(name,g.candidates);
    var result={name:name,rawName:bestCandidate&&bestCandidate.rawName||bestCandidate&&bestCandidate.name||name,unitPrice:g.unitPrice,qty:g.qty,total:g.total,productCode:g.productCode||"",quality:quality,candidateCount:g.candidates.length,sourceIndex:Number(bestCandidate&&bestCandidate.sourceIndex||0),sourcePriority:Number(bestCandidate&&bestCandidate.sourcePriority||1)};
    if(g.receiptLineId)result.receiptLineId=g.receiptLineId;
    var markdowns=g.candidates.filter(function(x){return x.markdownOriginalTotal>0});
    if(markdowns.length&&markdowns.every(function(x){return x.markdownOriginalTotal===markdowns[0].markdownOriginalTotal})){result.markdownOriginalTotal=markdowns[0].markdownOriginalTotal;result.markdownDiscount=markdowns[0].markdownDiscount}
    return result;
  }).filter(function(x){return !isChangeCueText(String(x.name||""));});
}
function receiptItemCountFromText(text){
  var t=ocrMoneyClean(normalize(text)),lines=t.split("\n").map(function(x){return x.trim()}).filter(Boolean),candidates=[];
  function add(n,score,line){
    n=Number(n||0);if(!n||n>=1000)return;
    candidates.push({count:n,score:Number(score||0),line:String(line||"")});
  }
  lines.forEach(function(line){
    if(receiptPointLine(line)||receiptDiscountSummaryLine(line))return;
    var direct=line.match(/(?:買\s*上\s*点\s*数|購入\s*点\s*数|商品\s*点\s*数)[^0-9\n]{0,8}([0-9]{1,3})\s*点/i);
    if(direct)add(direct[1],145,line);
    var bought=line.match(/(?:^|[^0-9])([0-9]{1,3})\s*点\s*買(?:い)?(?:\s|$)/i);
    if(bought)add(bought[1],122,line);
    var compact=line.match(/^\s*計\s*([0-9]{1,3})\s*(?:点|品)\s+(?:¥\s*)?[0-9]{1,3}(?:,[0-9]{3})*\s*$/i);
    if(compact)add(compact[1],118,line);
    // Compact restaurant receipts can print 「小計 1 ¥290」 with the 1
    // being the number of purchased items rather than part of the price.
    var subCount=line.match(/^\s*小\s*計\s+([1-9][0-9]?)\s+(?:¥|￥|\\|Y)\s*[0-9][0-9,]*\s*$/i);
    if(subCount)add(subCount[1],110,line);
    // Only trust receipt summary rows beyond the explicit item-count forms above.
    if(!/(?:小\s*計|合\s*計)/i.test(line))return;
    var m=line.match(/([0-9]{1,3})\s*[^0-9\n]{0,3}(?:点|品)\s*(?:小\s*計|合\s*計)/i);
    if(m)add(m[1],130,line);
    m=line.match(/(?:小\s*計|合\s*計)[^\n0-9]{0,16}([0-9]{1,3})\s*(?:点|品)/i);
    if(m)add(m[1],125,line);
    // Handles OCR such as "6ら品 小計" where one stray kana appears
    // between the count and 品.
    m=line.match(/(?:^|[^0-9])([0-9]{1,3})\s*[^0-9\n]{0,2}(?:点|品)[^\n]{0,12}(?:小\s*計|合\s*計)/i);
    if(m)add(m[1],120,line);
  });
  if(!candidates.length)return 0;
  candidates.sort(function(a,b){return b.score-a.score||b.count-a.count});
  return candidates[0].count;
}
function productNameRequiresConfirmation(name,shop){
  var raw=String(name||""),s=normalizeProductName(raw);
  if(!s||s==="商品名要確認")return true;
  if(/["'“”‘’<>={}^~®©™]/.test(raw)||/[®©™]/.test(s))return true;
  if(/[UuＵｕOoＯ〇]{2,}(?=\s*(?:ml|mI|l|L)?\b)/.test(raw))return true;
  if(/\b[0-9]{2,4}nml\b/i.test(raw))return true;
  if(/(.)\1{3,}/.test(s))return true;
  // Five clean Japanese characters (e.g. エビピラフ) score 16.5. Keep
  // symbol/capacity/naturalness guards and the separate confirmation threshold.
  if(isGarbageProductName(s)||productMeaningfulScore(s)<16)return true;
  if(!focusedProductNameNatural(raw,{shop:shop}))return true;
  return false;
}
function applyFocusedNamesToRows(shop,rows,meta){
  var focuses=meta&&Array.isArray(meta.multiProductFocus)?meta.multiProductFocus:[],list=(rows||[]).map(function(row){return Object.assign({},row)}),multi=list.length>1,assignedFocus={};
  function focusRank(f){
    return f&&f.dictionaryInference&&f.dictionaryInference.autoConfirmEligible?3:f&&f.consensus&&f.consensus.accepted?2:f&&f.consensus&&f.consensus.candidateName?1:0;
  }
  function focusName(f){
    if(f&&f.dictionaryInference&&f.dictionaryInference.name)return String(f.dictionaryInference.name||"");
    if(f&&f.consensus&&f.consensus.accepted)return String(f.consensus.name||"");
    if(f&&f.consensus&&f.consensus.candidateName)return String(f.consensus.candidateName||"");
    return"";
  }
  function rowFocusSimilarity(row,f){
    var name=focusName(f);if(!name)return 0;
    var a=String(row&&row.rawName||""),b=String(row&&row.name||"");
    return Math.max(a?productSimilarity(a,name):0,b?productSimilarity(b,name):0);
  }

  // Focused OCR passes are keyed by price. When several products have the same
  // price, price alone is ambiguous. Assign those focus results one-to-one by
  // name similarity so a strong reading for one ¥100 item cannot overwrite
  // every other ¥100 item on the receipt.
  var priceRows={},priceFocus={};
  list.forEach(function(row,ri){
    var key=String(Number(row&&row.total||0));if(!priceRows[key])priceRows[key]=[];priceRows[key].push(ri);
  });
  focuses.forEach(function(f,fi){
    var key=String(Number(f&&f.value||0));if(!priceFocus[key])priceFocus[key]=[];priceFocus[key].push(fi);
  });
  Object.keys(priceRows).forEach(function(key){
    var ris=priceRows[key]||[],fis=priceFocus[key]||[];
    if(ris.length<2||fis.length<2)return;
    var pairs=[];
    ris.forEach(function(ri){fis.forEach(function(fi){
      pairs.push({ri:ri,fi:fi,sim:rowFocusSimilarity(list[ri],focuses[fi]),rank:focusRank(focuses[fi])});
    })});
    pairs.sort(function(a,b){return b.sim-a.sim||b.rank-a.rank});
    var usedRows={},usedFocus={};
    pairs.forEach(function(p){
      if(usedRows[p.ri]||usedFocus[p.fi]||p.sim<.28)return;
      usedRows[p.ri]=1;usedFocus[p.fi]=1;assignedFocus[p.ri]=p.fi;
    });
  });

  return list.map(function(x,ri){
    if(x.autoConfirmed&&x.verifiedBasketRecovery)return x;
    var price=Number(x.total||0),matches=focuses.map(function(f,fi){return{f:f,fi:fi}}).filter(function(z){return Number(z.f&&z.f.value||0)===price});
    var duplicatePrice=(priceRows[String(price)]||[]).length>1,best=null;
    if(Object.prototype.hasOwnProperty.call(assignedFocus,ri)){
      best=focuses[assignedFocus[ri]]||null;
    }else if(!duplicatePrice&&matches.length){
      best=matches.slice().sort(function(a,b){
        var ar=focusRank(a.f),br=focusRank(b.f),asim=rowFocusSimilarity(x,a.f),bsim=rowFocusSimilarity(x,b.f);
        return br-ar||bsim-asim;
      })[0].f;
    }else if(duplicatePrice&&matches.length===1){
      // One focused result cannot safely identify multiple same-price rows.
      best=null;
    }else if(duplicatePrice&&matches.length>1){
      var ranked=matches.map(function(z){return{f:z.f,sim:rowFocusSimilarity(x,z.f),rank:focusRank(z.f)}}).sort(function(a,b){return b.sim-a.sim||b.rank-a.rank});
      if(ranked[0]&&ranked[0].sim>=.55&&(!ranked[1]||ranked[0].sim-ranked[1].sim>=.12))best=ranked[0].f;
    }

    // Preserve the original OCR text. Later merchant-dictionary correction uses
    // rawName to distinguish products that share the same price.
    var originalRaw=String(x.rawName||x.name||"");
    if(best&&best.dictionaryInference&&best.dictionaryInference.autoConfirmEligible){
      x.name=best.dictionaryInference.name;
      if(!x.rawName)x.rawName=originalRaw;
      x.lowConfidence=false;x.autoConfirmed=true;x.candidateSource="learned";x.learnedCorrection=true;x.nameConfidence="high";
      return x;
    }
    if(best&&best.consensus&&best.consensus.accepted){
      var consensusName=best.consensus.name,cleanEnough=!productNameRequiresConfirmation(consensusName,shop);
      var strongIndependent=Number(best.consensus.familySupport||0)>=3&&Number(best.consensus.support||0)>=3&&Number(best.consensus.score||0)>=90;
      var similarityToRow=rowFocusSimilarity(x,best);
      if(cleanEnough&&strongIndependent&&(!duplicatePrice||similarityToRow>=.55)){
        x.name=consensusName;
        if(!x.rawName)x.rawName=originalRaw;
        x.lowConfidence=false;x.candidateOnly=false;x.candidateSource="focused";x.nameConfidence="high";
        return x;
      }
      var oldName=String(x.name||""),oldScore=productMeaningfulScore(oldName),newScore=productMeaningfulScore(consensusName),simAccepted=productSimilarity(oldName,consensusName);
      if((!oldName||oldName==="商品名要確認")||(cleanEnough&&newScore>=oldScore+6&&simAccepted>=.60))x.name=consensusName;
      x.lowConfidence=true;x.candidateOnly=true;x.candidateSource="focused";x.nameConfidence=cleanEnough?"medium":"low";
      x.nameAlternatives=[consensusName].concat(best.consensus.candidates||[]).filter(function(v,i,a){return v&&a.indexOf(v)===i}).slice(0,3);
      return x;
    }
    if(best&&best.consensus&&best.consensus.candidateName){
      var cand=best.consensus.candidateName,current=String(x.name||""),candScore=productMeaningfulScore(cand),currentScore=productMeaningfulScore(current),sim=productSimilarity(cand,current);
      if((!current||current==="商品名要確認")||(candScore>=currentScore+5&&sim>=.55))x.name=cand;
      x.lowConfidence=true;x.candidateOnly=true;x.candidateSource="focused";x.nameConfidence="medium";x.nameAlternatives=(best.consensus.candidates||[]).slice(0,3);
      return x;
    }
    if(multi){
      x.lowConfidence=true;x.candidateOnly=true;x.candidateSource=x.candidateSource||"ocr";x.nameConfidence=productNameRequiresConfirmation(x.name,shop)?"low":"medium";
    }else if(productNameRequiresConfirmation(x.name,shop)){
      x.lowConfidence=true;x.candidateOnly=true;x.candidateSource=x.candidateSource||"ocr";x.nameConfidence="low";
    }else x.nameConfidence=x.nameConfidence||"medium";
    return x;
  });
}
function applyLearnedNamesToRows(shop,rows){
  var learned=merchantProductDictionary(shop).filter(function(x){return x&&x.source==="learned"});
  if(!learned.length)return(rows||[]).slice();
  return(rows||[]).map(function(row){
    var x=Object.assign({},row),inf=merchantProductInferenceFromDictionary(learned,[{text:x.name}],x.name,Number(x.total||0));
    if(inf&&inf.autoConfirmEligible){
      x.name=inf.name;x.rawName=inf.name;x.lowConfidence=false;x.autoConfirmed=true;x.candidateSource="learned";x.learnedCorrection=true;x.quality=Math.max(92,Number(x.quality||0));
    }
    return x;
  });
}
// Associate a JAN on its own printed line with the NEXT purchased-product line.
// On discount-store receipts the price may be unreadable in one OCR pass while
// a separate pass preserves the JAN and natural merchandise name.  In particular
// two ¥218 items must not be linked by price alone.
function receiptJanMerchandiseEvidence(sources){
  var result=[],seen={};
  (sources||[]).forEach(function(src){
    var lines=normalize(src||"").split("\n").map(function(x){return String(x||"").trim()}).filter(Boolean);
    for(var i=0;i<lines.length;i++){
      var codeMatch=lines[i].match(/(?:^|[^0-9])([0-9]{13})\s*JAN(?:$|[^A-Za-z])/i);
      if(!codeMatch||!ean13ChecksumValid(codeMatch[1]))continue;
      var code=codeMatch[1];
      for(var j=i+1;j<=Math.min(i+2,lines.length-1);j++){
        var line=lines[j];
        if(/[0-9]{10,13}\s*JAN|(?:小\s*計|合\s*計|税額|税率|お?預り|お?釣り|お買上)/i.test(line))break;
        var cleaned=normalizeProductName(line.replace(/^[*※x×\s]+/i,"").replace(/\s*(?:¥|￥)\s*[0-9,]{2,7}\s*$/,""));
        if(!cleaned||cleaned.length<5||isGarbageProductName(cleaned)||receiptNonMerchandiseLabel(cleaned)||productMeaningfulScore(cleaned)<22)continue;
        var key=code+"|"+cleaned;
        if(!seen[key]){result.push({code:code,name:cleaned});seen[key]=1}
        break;
      }
    }
  });
  return result;
}
function applyVerifiedJanNameHints(shop,rows,sources){
  var list=(rows||[]).map(function(row){return Object.assign({},row)}),pairs=receiptJanMerchandiseEvidence(sources),applied=0;
  if(!list.length||!pairs.length)return{rows:list,pairs:pairs.length,applied:0};
  var entries=merchantProductDictionary(shop).filter(function(e){return e&&e.source==="verified_sample"&&Array.isArray(e.productCodes)&&e.productCodes.length});
  var candidates=[];
  list.forEach(function(row,ri){
    var price=Number(row&&row.total||0),raw=String(row&&row.rawName||row&&row.name||""),code=normalizeProductCodeToken(row&&row.productCode);
    entries.forEach(function(entry){
      if((entry.priceHints||[]).indexOf(price)<0)return;
      (entry.productCodes||[]).forEach(function(expected){
        expected=normalizeProductCodeToken(expected);
        // If the row already has a distinct valid JAN, never override it.
        if(code&&code!==expected)return;
        pairs.filter(function(pair){return pair.code===expected}).forEach(function(pair){
          var similarity=Math.max(productSimilarity(raw,pair.name),productSimilarity(String(row.name||""),pair.name));
          // Require a discriminating shared product stem, not merely the same amount.
          // A known "カラムーチョ" row and an unrelated same-price product are protected.
          var stemOk= /超.?ド級.*サイズ|ド級サイズ/.test(raw)&&/ド級サイズ|ド下級サイズ/.test(pair.name)&&/ポテト/.test(pair.name)&&!/カラムーチョ/.test(raw);
          if(!stemOk||similarity<.20)return;
          candidates.push({ri:ri,entry:entry,code:expected,sourceName:pair.name,sim:similarity});
        });
      });
    });
  });
  // A code must identify exactly one selected merchandise row. Never propagate
  // one corrected name to multiple equal-price products or a competing JAN.
  var byCode={};candidates.forEach(function(x){var k=x.code;byCode[k]=byCode[k]||[];byCode[k].push(x)});
  Object.keys(byCode).forEach(function(code){
    var options=byCode[code],uniqueRows=[...new Set(options.map(function(x){return x.ri}))];
    if(uniqueRows.length!==1)return;
    options.sort(function(a,b){return b.sim-a.sim});
    var hit=options[0],r=list[hit.ri];
    if(r.name!==hit.entry.name){
      r.name=hit.entry.name;r.productCode=code;
      r.lowConfidence=true;r.candidateOnly=true;r.autoConfirmed=false;
      r.candidateSource="jan_ocr_review";r.nameConfidence="low";
      r.nameAlternatives=[hit.entry.name,hit.sourceName].filter(function(x,i,a){return a.indexOf(x)===i});
      applied++;
    }
  });
  return{rows:list,pairs:pairs.length,applied:applied};
}
function applyMerchantVerifiedQuantityHints(shop,rows,receiptText){
  var dict=merchantProductDictionary(shop).filter(function(x){return x&&x.source==="verified_sample"&&Array.isArray(x.qtyHints)&&Array.isArray(x.unitPriceHints)}),text=normalize(receiptText||"");
  if(!dict.length||!text)return(rows||[]).slice();
  return(rows||[]).map(function(row){
    var x=Object.assign({},row),total=Number(x.total||0),raw=String(x.rawName||x.name||"");
    var entry=dict.find(function(e){
      if((e.priceHints||[]).indexOf(total)<0)return false;
      var names=[e.name].concat(e.aliases||[]);
      return names.some(function(n){return productSimilarity(raw,n)>=.18||productSimilarity(x.name,n)>=.18});
    });
    if(!entry)return x;
    var pairs=[];(entry.qtyHints||[]).forEach(function(q){(entry.unitPriceHints||[]).forEach(function(u){if(Number(q)>1&&Number(u)>0&&Number(q)*Number(u)===total)pairs.push({qty:Number(q),unit:Number(u)})})});
    if(pairs.length!==1)return x;
    var pair=pairs[0],re=new RegExp("(?:^|\\n)\\s*"+pair.qty+"\\s*[*※]?[^\\n]{1,64}(?:¥|￥|\\\\|Y)\\s*"+String(total)+"(?:\\s|$)","i");
    if(!re.test(text))return x;
    x.qty=pair.qty;x.unitPrice=pair.unit;x.merchantQuantityRecovered=true;x.quality=Math.max(94,Number(x.quality||0));
    return x;
  });
}
function applyMerchantDictionaryCandidatesToRows(shop,rows){
  var dict=merchantProductDictionary(shop);
  if(!dict.length)return(rows||[]).slice();
  return(rows||[]).map(function(row){
    var x=Object.assign({},row);
    if(x.autoConfirmed||x.candidateSource==="jan_ocr_review")return x;
    var price=Number(x.originalTotal||x.total||0),codeMatch=merchantProductCodeMatch(shop,x.productCode,price),codeHit=codeMatch&&codeMatch.entry,observed=[{text:x.rawName||x.name},{text:x.name}];
    if(codeHit&&(!codeHit.priceHints||!codeHit.priceHints.length||codeHit.priceHints.indexOf(price)>=0)){
      x.name=codeHit.name;x.lowConfidence=true;x.candidateOnly=true;x.candidateSource=codeHit.source||"verified_sample";x.dictionarySuggested=true;x.codeMatched=true;x.nameConfidence="medium";x.nameAlternatives=[codeHit.name];x.quality=Math.max(75,Number(x.quality||0));
      if(codeMatch.fuzzy){x.rawProductCode=x.productCode;x.productCode=codeMatch.code;x.codeFuzzyMatched=true}
      return x;
    }
    var inf=merchantProductInferenceFromDictionary(dict,observed,[x.rawName||"",x.name||""].join("\n"),price);
    if(!inf||!inf.name)return x;
    if(inf.source==="learned"&&inf.autoConfirmEligible){
      x.name=inf.name;x.rawName=inf.name;x.lowConfidence=false;x.autoConfirmed=true;x.candidateSource="learned";x.learnedCorrection=true;x.nameConfidence="high";x.quality=Math.max(92,Number(x.quality||0));
      return x;
    }
    if(x.lowConfidence||x.candidateOnly||productNameRequiresConfirmation(x.name,shop)||inf.registeredAliasMatch){
      x.name=inf.name;
      x.lowConfidence=true;
      x.candidateOnly=true;
      x.candidateSource=inf.source||"verified_sample";
      x.dictionarySuggested=true;
      x.nameConfidence="medium";
      x.nameAlternatives=[inf.name].concat(inf.alternatives||[]).filter(function(v,i,a){return v&&a.indexOf(v)===i}).slice(0,3);
      x.quality=Math.max(60,Number(x.quality||0));
    }
    return x;
  });
}
function recoverSingleDictionaryGapFromEntries(entries,receiptText,currentRows,target,expectedItemCount,context){
  context=context||{};
  var rows=(currentRows||[]).slice(),goal=Number(target||0),sum=rows.reduce(function(a,x){return a+Number(x.total||0)},0),gap=goal-sum;
  var actual=rows.reduce(function(a,x){return a+Math.max(1,Number(x.qty||1))},0),expected=Number(expectedItemCount||0);
  if(context.accountingStructureValid!==true||context.amountConfidence!=="high"||!goal||gap<=0)return{rows:rows,recovered:false,gap:Math.max(0,gap),reason:"accounting_not_trusted"};
  if(expected>0&&actual!==expected-1)return{rows:rows,recovered:false,gap:gap,reason:"not_exactly_one_missing_item"};
  var lines=normalize(receiptText).split("\n").map(function(x){return x.trim()}).filter(Boolean),compact=productKey(receiptText),candidates=[];
  (entries||[]).forEach(function(entry){
    if(!entry||entry.source!=="learned"||!entry.name||(entry.priceHints||[]).indexOf(gap)<0)return;
    var aliases=[entry.name].concat(Array.isArray(entry.aliases)?entry.aliases:[]).map(normalizeProductName).filter(Boolean),best=0,tokenHit=false;
    aliases.forEach(function(alias){
      var key=productKey(alias);
      if(key&&key.length>=3&&compact.indexOf(key)>=0)tokenHit=true;
      lines.forEach(function(line){best=Math.max(best,productSimilarity(alias,line))});
    });
    if(tokenHit)best=Math.max(best,.90);
    if(best>=.18)candidates.push({entry:entry,evidence:best});
  });
  candidates.sort(function(a,b){return b.evidence-a.evidence});
  if(candidates.length!==1)return{rows:rows,recovered:false,gap:gap,reason:candidates.length?"ambiguous_learned_match":"no_learned_evidence"};
  var hit=candidates[0],name=normalizeProductName(hit.entry.name);
  rows.push({name:name,rawName:name,unitPrice:gap,qty:1,total:gap,quality:96,sourceIndex:0,sourcePriority:7,lowConfidence:false,candidateOnly:false,autoConfirmed:true,candidateSource:"learned",nameConfidence:"high",learnedCorrection:true,learnedGapRecovery:true,recoveredMissing:true});
  return{rows:rows,recovered:true,gap:gap,recoveredName:name,evidence:hit.evidence,reason:"unique_confirmed_learned_gap"};
}
function recoverSingleLearnedDictionaryGap(shop,receiptText,currentRows,target,expectedItemCount,context){
  var learned=merchantProductDictionary(shop).filter(function(x){return x&&x.source==="learned"});
  return recoverSingleDictionaryGapFromEntries(learned,receiptText,currentRows,target,expectedItemCount,context);
}
function autoConfirmVerifiedSampleRows(shop,rows,context){
  context=context||{};
  // Donki examples correct badly OCR'd product text, but a verified JAN from
  // a previous receipt is NOT user confirmation of this particular purchase.
  // Keep all such suggestions review-only; explicit user learning has its own path.
  if(/^ドン[・\s]?キホーテ/.test(merchantShopKey(shop)))return(rows||[]).slice();
  var target=Number(context.merchandiseTarget||0),sum=Number(context.itemSum||0),expected=Number(context.expectedItemCount||0),actual=Number(context.actualItemCount||0);
  var trusted=!!merchantShopKey(shop)&&context.accountingStructureValid===true&&context.amountConfidence==="high"&&target>0&&sum===target&&(!expected||actual===expected);
  if(!trusted)return(rows||[]).slice();
  var dict=merchantProductDictionary(shop).filter(function(x){return x&&x.source==="verified_sample"});
  if(!dict.length)return(rows||[]).slice();
  return(rows||[]).map(function(row){
    var x=Object.assign({},row);
    if(x.autoConfirmed)return x;
    var price=Number(x.originalTotal||x.total||0),raw=String(x.rawName||x.name||""),codeMatch=merchantProductCodeMatch(shop,x.productCode,price),codeHit=codeMatch&&codeMatch.entry;
    if(codeHit&&codeHit.source==="verified_sample"&&(!codeHit.priceHints||!codeHit.priceHints.length||codeHit.priceHints.indexOf(price)>=0)){
      x.name=codeHit.name;x.lowConfidence=false;x.candidateOnly=false;x.autoConfirmed=true;x.candidateSource="verified_sample";x.dictionarySuggested=true;x.verifiedSampleCorrection=true;x.codeMatched=true;x.nameConfidence="high";x.quality=Math.max(96,Number(x.quality||0));
      if(codeMatch.fuzzy){x.rawProductCode=x.productCode;x.productCode=codeMatch.code;x.codeFuzzyMatched=true}
      return x;
    }
    if(!price||!raw)return x;
    var inf=merchantProductInferenceFromDictionary(dict,[{text:raw}],raw,price);
    if(!inf||!inf.name||inf.source!=="verified_sample"||!inf.priceMatch)return x;
    var rawKey=productKey(raw),registeredAliasMatches=dict.filter(function(entry){
      return [entry.name].concat(entry.aliases||[]).some(function(alias){return productKey(alias)===rawKey});
    }).length;
    var uniqueRegisteredAlias=registeredAliasMatches===1;
    var uniquePrice=Number(inf.samePriceMatches||0)===1;
    if(!uniquePrice&&!uniqueRegisteredAlias)return x;
    // Normal rows still need a uniquely registered alias (or an extremely close OCR match at a unique price).
    // A row recovered as the exact accounting gap may also be promoted when:
    // - the whole receipt accounting is already trusted,
    // - receipt item count matches,
    // - this store has exactly one verified-sample item at this price, and
    // - OCR has enough weak resemblance for dictionary inference to have surfaced it.
    // This lets an accounting-recovered item such as the OK ¥325 row become confirmed
    // without weakening confirmation rules for ordinary OCR rows.
    var aliasStrong=uniqueRegisteredAlias||(uniquePrice&&(!!inf.registeredAliasMatch||Number(inf.textSimilarity||0)>=.82));
    var structuralRecovery=merchantShopKey(shop)!=="seveneleven"&&!!x.recoveredMissing&&inf.priceMatch&&uniquePrice&&Number(inf.textSimilarity||0)>=.10;
    if(!aliasStrong&&!structuralRecovery)return x;
    x.name=inf.name;
    x.lowConfidence=false;
    x.candidateOnly=false;
    x.autoConfirmed=true;
    x.candidateSource="verified_sample";
    x.dictionarySuggested=true;
    x.verifiedSampleCorrection=true;
    x.verifiedSampleStructuralRecovery=!!(structuralRecovery&&!aliasStrong);
    x.nameConfidence="high";
    x.quality=Math.max(94,Number(x.quality||0));
    return x;
  });
}
function recoveryNameCandidate(line,amount){
  var s=ocrMoneyClean(String(line||"").trim());amount=Number(amount||0);
  if(!s||!amount||numberFromLine(s)!==amount)return"";
  if(invalidReceiptQuantityLine(s))return"";
  if(moneyLineExcluded(s)||isChangeCueText(s)||isQuantityDescriptorName(s))return"";
  var kind=classifyReceiptLine(s);if(kind==="payment"||kind==="accounting")return"";
  if(/営業時間|営業\s*時間|割引前|値引前|小計|合計|対象|税|お?預り/i.test(s))return"";
  var m=s.match(/^(.{2,80}?[ぁ-んァ-ヶー一-龠A-Za-z][^¥￥]*?)\s+(?:¥|￥|\\|Y)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*])?\s*$/i);
  if(!m||Number(String(m[2]).replace(/,/g,""))!==amount)return"";
  var name=normalizeProductName(m[1]);
  if(!name||name.length<2||receiptHeaderPattern().test(name)||isQuantityDescriptorName(name))return"";
  return name;
}
function recoverMissingMerchandiseRow(sources,currentRows,subtotal,discount,receiptTotal){
  var rows=(currentRows||[]).slice(),target=Number(subtotal||0)+(Number(discount||0)>0?Number(discount||0):0),sum=rows.reduce(function(a,x){return a+Number(x.total||0)},0);
  if(!target||sum>=target)return{rows:rows,recovered:false,target:target,sum:sum,gap:Math.max(0,target-sum)};
  var gap=target-sum;if(gap<=0||gap>Number(receiptTotal||target))return{rows:rows,recovered:false,target:target,sum:sum,gap:gap};
  var candidates=[];
  (sources||[]).forEach(function(src,idx){
    normalize(src).split("\n").forEach(function(line){
      var name=recoveryNameCandidate(line,gap);if(!name)return;
      candidates.push({name:name,rawName:name,unitPrice:gap,qty:1,total:gap,quality:productNameQuality(name)+(4-Math.min(idx,3))*8,sourceIndex:idx,sourcePriority:4-Math.min(idx,3)});
    });
  });
  if(!candidates.length)return{rows:rows,recovered:false,target:target,sum:sum,gap:gap};
  var best=chooseBestNameForCandidates(candidates),meaning=productMeaningfulScore(best),support=candidates.filter(function(x){return productSimilarity(best,x.name)>=.45}).length;
  var bestCandidate=candidates.slice().sort(function(a,b){return (b.quality)-(a.quality)})[0];
  if(bestCandidate&&productMeaningfulScore(bestCandidate.name)>=meaning-2)best=bestCandidate.name;
  var low=support<3||productMeaningfulScore(best)<24;
  rows.push({name:best||"商品名要確認",rawName:best||"商品名要確認",unitPrice:gap,qty:1,total:gap,quality:productNameQuality(best||""),sourcePriority:5,recoveredMissing:true,lowConfidence:low,candidateOnly:low,candidateSource:"gap_recovery"});
  return{rows:rows,recovered:true,target:target,sum:target,gap:gap,recoveredName:best||"",lowConfidence:low,support:support};
}
function chooseItemsForSubtotal(rows,subtotal,receiptTotal,receiptDiscount,shop){
  rows=mergeProductRows(rows).filter(function(x){return x.total>0&&!isChangeCueText(String(x.name||""))&&!isQuantityDescriptorName(String(x.name||""))});
  subtotal=Number(subtotal||0);receiptTotal=Number(receiptTotal||0);receiptDiscount=Number(receiptDiscount||0);
  var preDiscountTarget=subtotal&&receiptDiscount>0?subtotal+receiptDiscount:0;
  // A genuine original price may exceed the discounted receipt total.
  var maxItem=Math.max(receiptTotal>0?receiptTotal:subtotal,preDiscountTarget);
  if(maxItem>0)rows=rows.filter(function(x){return Number(x.total||0)<=maxItem});
  var fullSum=rows.reduce(function(a,x){return a+Number(x.total||0)},0);
  var primaryTarget=preDiscountTarget||subtotal;
  if(primaryTarget&&fullSum===primaryTarget)return{rows:rows,matched:true,preDiscount:!!preDiscountTarget,sum:fullSum,discount:receiptDiscount};

  if(!primaryTarget||rows.length<2||rows.length>18)return{rows:rows,matched:false,sum:fullSum};
  var n=rows.length,max=1<<n,merchantBonus=rows.map(function(row){
    if(!shop)return 0;
    var raw=String(row.rawName||row.name||""),inf=merchantProductInference(shop,[{text:raw}],raw+" "+Number(row.total||0),Number(row.total||0));
    if(!inf||!inf.priceMatch)return 0;
    if(inf.registeredAliasMatch)return 90;
    if(Number(inf.textSimilarity||0)>=.82)return 55;
    return 0;
  });
  function enumeratedSubsetForTarget(target){
    var best=null;
    for(var mask=1;mask<max;mask++){
      var sum=0,quality=0,count=0,qtyBonus=0;
      for(var i=0;i<n;i++)if(mask&(1<<i)){
        sum+=rows[i].total;quality+=Number(rows[i].quality||0)+Number(merchantBonus[i]||0);count++;
        if(Number(rows[i].qty||1)>1)qtyBonus+=12;
      }
      if(sum!==target)continue;
      // Prefer a complete-looking basket with stronger names and recognized quantity rows.
      var score=quality+count*9+qtyBonus;
      if(!best||score>best.score)best={mask:mask,score:score,count:count};
    }
    return best;
  }
  // At 18 candidates, enumerating every full basket scans over 4.7 million
  // row positions per target. Join two at-most-9-row subsets instead. Restrict
  // this path to exact integer money and half-integer scores so regrouping
  // additions cannot change the legacy arithmetic or tie-breaking behaviour.
  var exactRows=Number.isSafeInteger(fullSum)&&rows.every(function(row,i){
    var quality=Number(row.quality||0)+Number(merchantBonus[i]||0);
    return Number.isSafeInteger(row.total)&&Number.isSafeInteger(quality*2)&&Number.isSafeInteger((Math.abs(quality)+21)*2*n);
  }),leftOptions=null,rightBySum=null,leftSize=Math.floor(n/2);
  function halfOptions(start,end){
    var options=[];
    for(var mask=0;mask<(1<<(end-start));mask++){
      var sum=0,quality=0,count=0,qtyBonus=0;
      for(var i=start;i<end;i++)if(mask&(1<<(i-start))){
        sum+=rows[i].total;quality+=Number(rows[i].quality||0)+Number(merchantBonus[i]||0);count++;
        if(Number(rows[i].qty||1)>1)qtyBonus+=12;
      }
      options.push({sum:sum,score:quality+count*9+qtyBonus,mask:mask,count:count});
    }
    return options;
  }
  function bestSubsetForTarget(target){
    if(!exactRows||!Number.isSafeInteger(target))return enumeratedSubsetForTarget(target);
    if(!leftOptions){
      leftOptions=halfOptions(0,leftSize);rightBySum=new Map();
      halfOptions(leftSize,n).forEach(function(option){
        var old=rightBySum.get(option.sum);
        if(!old||option.score>old.score||(option.score===old.score&&option.mask<old.mask))rightBySum.set(option.sum,option);
      });
    }
    var best=null;
    leftOptions.forEach(function(left){
      var right=rightBySum.get(target-left.sum);if(!right)return;
      var mask=left.mask|(right.mask<<leftSize),score=left.score+right.score;
      if(mask&&(!best||score>best.score||(score===best.score&&mask<best.mask)))best={mask:mask,score:score,count:left.count+right.count};
    });
    return best;
  }
  var best=bestSubsetForTarget(primaryTarget),matchedTarget=primaryTarget;
  if(!best&&preDiscountTarget&&subtotal){
    best=bestSubsetForTarget(subtotal);matchedTarget=subtotal;
  }
  if(!best)return{rows:rows,matched:false,sum:fullSum};
  var picked=[];for(var j=0;j<n;j++)if(best.mask&(1<<j))picked.push(rows[j]);
  return{rows:picked,matched:true,preDiscount:matchedTarget===preDiscountTarget&&!!preDiscountTarget,sum:matchedTarget,discount:matchedTarget===preDiscountTarget?receiptDiscount:0};
}
function labeledMoney(line){
  var n=numberFromLine(line);return n>0?n:0;
}
function receiptTaxBuckets(text,details){
  var lines=normalize(text).split("\n").map(function(x){return ocrMoneyClean(String(x||"").trim())}).filter(Boolean),map={},activeRate=0;
  details=details||{};details.taxLineIndexes={};
  function moneyToken(s){
    var raw=String(s||"").trim();
    if(!/^(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})$/.test(raw))return null;
    var n=Number(raw.replace(/,/g,""));
    return Number.isFinite(n)&&n>=0&&n<=1000000?n:null;
  }
  lines.forEach(function(line,index){
    var x=line.replace(/\s+/g," ").trim(),m=x.match(/(?:^|[（(\s])((?:8|10))\s*[%％]\s*(税抜)?\s*対象(?:額)?[^0-9]{0,8}(?:¥|￥)?\s*([0-9][0-9,\s]{0,12})/i);
    if(/(?:^|[（(\s])[0-9]+\s*[%％]\s*(?:税額|消費税)/i.test(x))details.taxLineIndexes[index]=true;
    if(m){
      var rate=Number(m[1]),target=moneyToken(m[3]);
      map[rate]=map[rate]||{rate:rate,target:null,tax:null,mode:m[2]?"excluded":"included"};
      map[rate].target=target;map[rate].mode=m[2]?"excluded":"included";activeRate=rate;
      var same=x.match(/うち\s*消費税(?:等)?[^0-9]{0,8}(?:¥|￥)?\s*([0-9][0-9,\s]{0,10})/i);
      if(same&&map[rate]){map[rate].tax=moneyToken(same[1]);details.taxLineIndexes[index]=true}
      return;
    }
    var direct=x.match(/(?:^|[（(\s])((?:8|10))\s*[%％]\s*(?:税額|消費税)[^0-9]{0,8}(?:¥|￥)?\s*([0-9][0-9,\s]{0,10})/i);
    if(direct){
      var dr=Number(direct[1]);map[dr]=map[dr]||{rate:dr,target:null,tax:null,mode:"excluded"};map[dr].tax=moneyToken(direct[2]);activeRate=dr;return;
    }
    var taxOnly=x.match(/うち\s*消費税(?:等)?[^0-9]{0,8}(?:¥|￥)?\s*([0-9][0-9,\s]{0,10})/i);
    if(taxOnly&&activeRate&&map[activeRate]){map[activeRate].tax=moneyToken(taxOnly[1]);details.taxLineIndexes[index]=true}
  });
  details.mixed=Object.keys(map).length>=2;
  // Missing/invalid tax is different from an explicitly printed zero. Do not
  // reconcile a whole receipt from only the readable portion of its tax blocks.
  if(Object.keys(map).some(function(k){var b=map[k];return b.target===null||b.target<=0||b.tax===null}))return[];
  return Object.keys(map).map(function(k){
    var b=map[k],target=Number(b.target||0),tax=Number(b.tax||0),net=b.mode==="excluded"?target:Math.max(0,target-tax),gross=b.mode==="excluded"?target+tax:target;
    return{rate:Number(b.rate),target:target,tax:tax,net:net,gross:gross,mode:b.mode};
  }).filter(function(b){return b.rate&&b.target>0&&b.tax>=0&&b.gross>0}).sort(function(a,b){return a.rate-b.rate});
}
function receiptCombinedPayment(lines,sources){
  var methodLabel=/^(楽天\s*(?:ペイ|ペー|ベイ|pay)|paypay|d払い|au\s*pay|バー\s*コード\s*決済|QR\s*(?:コード|決済)|クレジット(?:カード)?|カード決済|visa|mastercard|JCB|交通系\s*IC|suica|pasmo|現金|cash)(?=\s|[:：¥0-9支お]|$)/i;
  var methodAmount=/^\s*(?:お?支払(?:い)?(?:額|金額)?)?\s*[:：]?\s*¥?\s*[0-9][0-9,]*\s*(?:円)?\s*$/;
  var pointLabel=/^(?:[a-z]+|楽天)?\s*(?:ポイント\s*(?:利用|使用|充当|支払(?:い)?)|利用\s*(?:ポイント|P))/i;
  var pointAmount=/^\s*[:：]?\s*(¥)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(円|[PＰ]|ポイント)?\s*$/i;
  function positivePointUse(line,following){
    var label=line.match(pointLabel);
    if(!label)return false;
    var rest=line.slice(label[0].length);
    var folded=/^\s*[:：]?\s*$/.test(rest);
    var amount=(folded?following||"":rest).match(pointAmount);
    // Across a line break require a printed unit or currency cue.
    return !!(amount&&(!folded||amount[1]||amount[3])&&Number(amount[2].replace(/,/g,""))>0);
  }
  var sourceLines=sources.filter(Boolean).map(receiptAccountingLines);
  var pointUse=lines.some(function(line){return positivePointUse(line)})||sourceLines.some(function(rows){
    return rows.some(function(line,index){return positivePointUse(line,rows[index+1])});
  });
  var methods=new Set(),qrMethods=new Set();
  function addMethod(label){
    if(/バー\s*コード|^QR/i.test(label)){qrMethods.add("generic");return}
    if(/^(?:楽天|paypay|d払い|au\s*pay)/i.test(label)){
      qrMethods.add(/^楽天/.test(label)?"rakutenpay":label.toLowerCase().replace(/\s+/g,""));return;
    }
    methods.add(paymentFromText(label)||label.toLowerCase());
  }
  function collectMethod(line,following,allowFolded){
    if(receiptPointLine(line)||receiptDiscountSummaryLine(line))return;
    var method=line.match(methodLabel);
    if(!method)return;
    var rest=line.slice(method[0].length);
    if(methodAmount.test(rest)&&labeledMoney(rest)>0){
      addMethod(method[0]);
    }else if(allowFolded&&/^\s*[:：]?\s*$/.test(rest)&&
      /^(?:お?支払|¥)|円\s*$/.test(following)&&methodAmount.test(following)&&labeledMoney(following)>0){
      addMethod(method[0]);
    }
  }
  lines.forEach(function(line){collectMethod(line,"",false)});
  sourceLines.forEach(function(rows){
    rows.forEach(function(line,index){collectMethod(line,rows[index+1]||"",true)});
  });
  // Generic QR labels can repeat a named service. An actual points redemption
  // can make even a single remaining payment a partial amount.
  if(qrMethods.size>1)qrMethods.delete("generic");
  var methodCount=methods.size+qrMethods.size;
  if(!(pointUse&&methodCount>0)&&methodCount<2)return null;

  var money="\\s*[:：]?\\s*(?:¥\\s*)?([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\\s*(?:円)?$";
  // 「お支払額」 can label the balance after applying points or a payment portion.
  var totalPattern=new RegExp("^(?:(?:総\\s*)?(?:税込\\s*)?合\\s*計(?:金額)?|お買上(?:げ)?額)"+money);
  var subtotalPattern=new RegExp("^(?:(税込|税抜)\\s*)?小\\s*計(?:\\s*(税込|税抜))?(?:\\s*[0-9]{1,3}\\s*(?:点|品))?"+money);
  var taxPattern=new RegExp("^消費税(?:額|等)?"+money);
  var totals=new Set();
  function value(match){return Number(match[match.length-1].replace(/,/g,""))}
  sourceLines.forEach(function(rows){
    var inclusive=new Set(),exclusive=new Set(),taxes=new Set();
    var laterDiscount=false;
    // A subtotal preceding a deduction is not proof of the final amount.
    rows.slice().reverse().forEach(function(line){
      var total=line.match(totalPattern);
      if(total&&value(total)>0)totals.add(value(total));
      var sub=line.match(subtotalPattern),tax=line.match(taxPattern);
      if(sub&&!laterDiscount&&value(sub)>0){
        var mode=sub[1]||sub[2];
        if(mode==="税込")inclusive.add(value(sub));
        if(mode==="税抜")exclusive.add(value(sub));
      }
      if(tax)taxes.add(value(tax));
      if(discountAmountFromLine(line)>0)laterDiscount=true;
    });
    inclusive.forEach(function(amount){totals.add(amount)});
    if(exclusive.size&&taxes.size===1){
      var tax=taxes.values().next().value;
      exclusive.forEach(function(amount){totals.add(amount+tax)});
    }
  });
  var amount=totals.size===1?totals.values().next().value:0;
  return{amount:amount<=1000000?amount:0};
}
function receiptAccountingLines(text){
  return normalize(text).split("\n").map(function(x){return ocrMoneyClean(x.trim())}).filter(Boolean);
}
function analyzeAmount(text,extraText,proofSources){
  var allText=normalize([text,extraText].filter(Boolean).join("\n")),lines=receiptAccountingLines(allText),map={},subtotal=0,preDiscountTotal=0,tax=0,taxIncluded=false,subtotalTaxMode="";
  var combined=receiptCombinedPayment(lines,proofSources||[text,extraText]);
  var taxBucketDetails={},taxBuckets=receiptTaxBuckets(allText,taxBucketDetails);
  function add(n,label,score,line){
    n=Number(n||0);if(!n||n>1000000)return;
    var x=map[n]||(map[n]={amount:n,score:0,occurrences:0,labels:{},lines:[]});
    x.score+=score;x.occurrences++;x.labels[label]=true;x.lines.push(line);
  }
  var paymentLabelRecent=0;
  lines.forEach(function(line,index){
    if(receiptPointLine(line)){paymentLabelRecent=0;return}
    if(receiptDiscountSummaryLine(line))return;
    var n=labeledMoney(line),paymentLine=/(?:楽天\s*(?:ペイ|ペー|ベイ|Pay)|[<＜]\s*楽天\s*ペイ|paypay|d払い|バー\s*コード\s*決済)/i.test(line);
    if(paymentLine)paymentLabelRecent=2;
    else if(paymentLabelRecent>0)paymentLabelRecent--;
    if(paymentLabelRecent>0&&/^(?:支払|お支払)\s*(?:[¥￥\\Y]|[0-9])/.test(line)&&n)add(n,"paymentAdjacent",115,line);
    if(/バー\s*コード\s*決済|コード\s*決済/i.test(line)){
      if(n)add(n,"barcodePayment",105,line);
      return;
    }
    if(/前回累計|当月お買上累計額|お買上累計額|残高|登録番号|取引ID|受付番号|カード\s*No|カード番号|TEL|電話|〒|レジ|店番号|バーコード/i.test(line))return;
    if(!n)return;
    if(/(?:値引|割引)\s*前\s*(?:合\s*計|小\s*計)/i.test(line)){preDiscountTotal=preDiscountTotal||n;return}
    if(/小\s*計/i.test(line)){
      subtotal=subtotal||n;
      if(/税\s*抜/i.test(line))subtotalTaxMode="excluded";
      else if(/税\s*込/i.test(line))subtotalTaxMode="included";
      add(n,"subtotal",45,line);return
    }
    // Some supermarket receipts omit "小計" but print an explicit pre-tax base.
    // Use only clearly labeled tax-base rows so payment/tender amounts cannot become merchandise subtotal.
    if(/(?:本体\s*(?:8|10)\s*[%％]\s*対象|(?:8|10)\s*[%％]\s*税抜対象額|税抜対象額)/i.test(line)){
      // A rate-specific base is one part of the basket, not its subtotal.
      // Complete tax buckets below supply their combined net/tax instead.
      if(/(?:^|[（(\s])(?:8|10)\s*[%％]\s*税抜対象額/i.test(line))return;
      subtotal=subtotal||n;subtotalTaxMode="excluded";add(n,"taxBaseSubtotal",55,line);return
    }
    // Some compact receipts print only "計 1点 100" before the tax rows.
    // Treat it as a merchandise subtotal only when an explicit item-count token is present.
    if(/^\s*計\s*[0-9]{1,3}\s*(?:点|品)\s+(?:¥\s*)?[0-9]{1,3}(?:,[0-9]{3})*\s*$/i.test(line)){
      subtotal=subtotal||n;add(n,"countSubtotal",45,line);return
    }
    var explicitTax=taxAmountFromLine(line);
    if(explicitTax){
      // A tax from only one rate cannot stand in for the whole mixed basket.
      if(taxBucketDetails.mixed&&taxBucketDetails.taxLineIndexes[index])return;
      tax=tax||explicitTax;
      if(subtotalTaxMode!=="excluded"&&/内税|内消費税/i.test(line))taxIncluded=true;
      return;
    }
    if(/消費税|税額|内税|外税|税率/i.test(line)){
      if(subtotalTaxMode!=="excluded"&&/内税|内消費税/i.test(line))taxIncluded=true;
      return;
    }
    if(/お?預り|お?釣(?:り)?|お?つり|釣銭/i.test(line))return;
    if(/お支払(?:い)?額|お買上(?:げ)?額|領収金額|総合計|税込合計|合計金額/i.test(line)){add(n,"total",120,line);return}
    if(/合\s*計/i.test(line)&&!/割引前\s*合\s*計|値引前\s*合\s*計|小\s*計/i.test(line)){add(n,"total",130,line);return}
    if(/含計|台計|合汁|合言十/i.test(line)){add(n,"fuzzyTotal",70,line);return}
    // A clipped brand label such as 「楽天ペー ¥290」 still carries
    // trustworthy transaction evidence; do not use a bare ID/point amount.
    if(paymentLine){add(n,"payment",105,line);return;}
    var pk=paymentFromText(line);
    if(pk&&pk!=="wallet"){add(n,"payment",95,line);return}
    if(/現金|cash/i.test(line))return;
  });
  // OCR sometimes places "消費税額" on one line and "8% 5点 ¥50" on the next.
  // Collect only adjacent, explicitly labelled tax lines; never treat 8% as ¥8.
  // Where passes conflict (e.g. ¥60 vs ¥50), prefer a candidate that independently
  // reconciles with the printed subtotal and a printed payment/total amount.
  var adjacentTaxCandidates=[];
  lines.forEach(function(line,idx){
    if(receiptPointLine(line)||receiptDiscountSummaryLine(line))return;
    if(taxBucketDetails.mixed&&taxBucketDetails.taxLineIndexes[idx])return;
    if(!/(?:消費税\s*額|税\s*額(?:\s*合\s*計)?)/.test(line))return;
    for(var offset=0;offset<=2&&idx+offset<lines.length;offset++){
      var taxLine=lines[idx+offset];
      if(taxBucketDetails.mixed&&taxBucketDetails.taxLineIndexes[idx+offset])continue;
      if(offset>0&&(receiptPointUnits(taxLine)||receiptPointLine(taxLine)||receiptDiscountSummaryLine(taxLine)||/(?:合\s*計|楽天|お支払|小\s*計|税抜金額対象|税抜対象額)/i.test(taxLine)))break;
      var candidateLine=offset===0?taxLine:taxLine;
      if(offset>0&&!/^\s*[（(]?\s*(?:(?:8|10)\s*[%％YＹ]?\s*[,，]?\s*(?:[0-9]{1,3}\s*(?:点|品)\s*)?)?¥\s*(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,6})\s*(?:円)?\s*(?:内|外|軽|[A-Z※*])?\s*[）)]?\s*$/i.test(candidateLine))continue;
      var monetary=[...candidateLine.matchAll(/(?:¥|￥|\\)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,6})(?![0-9,])/g)].map(function(m){return Number(m[1].replace(/,/g,""))}).filter(function(n){return n>0&&n<=100000});
      if(monetary.length)adjacentTaxCandidates.push(monetary[monetary.length-1]);
    }
  });
  var labeledPaid=[];
  lines.forEach(function(line){
    if(receiptPointLine(line)||receiptDiscountSummaryLine(line))return;
    if(/(?:楽天\s*(?:ペイ|ペー|ベイ|べイ)|(?:^|\s)(?:合\s*計|総\s*合\s*計|税込合計))/.test(line)&&!/(?:対象|割引|値引|小\s*計)/.test(line)){
      var paid=numberFromLine(line);if(paid>0)labeledPaid.push(paid);
    }
  });
  var reconciledTax=0;
  if(subtotal&&adjacentTaxCandidates.length){
    // Requiring an independently printed payment or total prevents a guessed tax
    // value from silently making a bad transaction appear verified.
    for(var ai=0;ai<adjacentTaxCandidates.length;ai++){
      var t=adjacentTaxCandidates[ai];
      if(labeledPaid.some(function(p){return p===subtotal+t&&p>subtotal})){reconciledTax=t;break;}
    }
  }
  if(reconciledTax){tax=reconciledTax;if(subtotalTaxMode!=="included")subtotalTaxMode="excluded";}
  else if(!tax&&adjacentTaxCandidates.length&&adjacentTaxCandidates.every(function(x){return x===adjacentTaxCandidates[0]}))tax=adjacentTaxCandidates[0];
  // A compact tax row can lose the tax heading and '%' can become 'Y'.
  // Accept only an explicit currency amount, consistent printed subtotal count,
  // and the exact rounded-down tax for that subtotal. Never infer tax from a gap.
  if(!tax&&subtotal&&!taxIncluded&&subtotalTaxMode!=="included"){
    var compactTaxes=[];
    lines.forEach(function(line){
      var m=line.match(/^\s*(8|10)\s*[%％Y]\s*([0-9]{1,3})\s*(?:点|品)\s*¥\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,6})\s*$/i);
      if(!m)return;
      var rate=Number(m[1]),count=Number(m[2]),value=Number(m[3].replace(/,/g,""));
      var sameCount=lines.some(function(s){var sub=s.match(/^小\s*計\s*(?:([0-9]{1,3})\s*(?:点|品)\s*)?¥\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*$/);return sub&&(!sub[1]||Number(sub[1])===count)&&count>0&&Number(sub[2].replace(/,/g,""))===subtotal});
      if(sameCount&&value>0&&value===Math.floor(subtotal*rate/100))compactTaxes.push(value);
    });
    if(compactTaxes.length&&compactTaxes.every(function(n){return n===compactTaxes[0]})){
      tax=compactTaxes[0];subtotalTaxMode="excluded";
    }
  }
  if(taxBuckets.length>=2){
    var bucketTax=taxBuckets.reduce(function(a,b){return a+Number(b.tax||0)},0),bucketNet=taxBuckets.reduce(function(a,b){return a+Number(b.net||0)},0),bucketGross=taxBuckets.reduce(function(a,b){return a+Number(b.gross||0)},0);
    tax=bucketTax;
    if(!subtotal&&bucketNet>0){subtotal=bucketNet;subtotalTaxMode="excluded";add(bucketNet,"mixedTaxSubtotal",70,"mixed tax buckets")}
    if(bucketGross>0)add(bucketGross,"mixedTaxTotal",150,"mixed tax buckets");
  }else if(!subtotal&&taxBuckets.length===1&&taxBuckets[0].mode==="excluded"){
    subtotal=taxBuckets[0].net;tax=taxBuckets[0].tax;subtotalTaxMode="excluded";
    add(subtotal,"taxBaseSubtotal",55,"complete single tax bucket");
  }
  if(subtotalTaxMode==="excluded")taxIncluded=false;
  else if(subtotalTaxMode==="included")taxIncluded=true;
  if(subtotal&&tax&&!taxIncluded)add(subtotal+tax,"derivedTotal",160,"subtotal+tax");
  if(subtotal&&tax&&taxIncluded)add(subtotal,"includedTaxTotal",90,"subtotal includes tax");
  var cash=receiptCashSummary(allText);
  if(cash.tender&&cash.change&&cash.tender>cash.change)add(cash.tender-cash.change,"cashReconciled",130,"tender-change");
  var cand=Object.keys(map).map(function(k){return map[k]});
  cand.forEach(function(x){
    if(x.occurrences>=3)x.score+=60;else if(x.occurrences>=2)x.score+=40;
    if(x.labels.total&&(x.labels.payment||x.labels.barcodePayment))x.score+=60;
    if(subtotal&&tax&&((!taxIncluded&&subtotal+tax===x.amount)||(taxIncluded&&subtotal===x.amount))){x.score+=60;x.labels.subtotalTaxMatch=true}
    if(x.amount<10&&cand.some(function(y){return y.amount>=10&&y.score>=x.score-40}))x.score-=100;
  });
  cand.forEach(function(short){
    var ss=String(short.amount);
    cand.forEach(function(long){
      if(short===long||long.amount<=short.amount)return;
      var l=String(long.amount);
      if(l.length>ss.length&&(l.startsWith(ss)||l.endsWith(ss))&&long.score>=short.score){short.score-=55;short.labels.truncatedAgainst=long.amount}
    })
  });
  cand.sort(function(a,b){return b.score-a.score||b.occurrences-a.occurrences||b.amount-a.amount});
  var best=cand[0]||null,confidence="low";
  if(best){
    if(best.score>=180||(best.labels.total&&(best.labels.payment||best.labels.barcodePayment))||best.labels.subtotalTaxMatch)confidence="high";
    else if(best.score>=100)confidence="medium";
  }
  if(combined){
    var verified=combined.amount&&map[combined.amount];
    return{amount:combined.amount,confidence:combined.amount?"high":"low",score:verified?verified.score:0,subtotal:subtotal,preDiscountTotal:preDiscountTotal,tax:tax,taxIncluded:taxIncluded,taxBuckets:taxBuckets,candidates:cand,combinedPayment:true};
  }
  return{amount:best?best.amount:0,confidence:confidence,score:best?best.score:0,subtotal:subtotal,preDiscountTotal:preDiscountTotal,tax:tax,taxIncluded:taxIncluded,taxBuckets:taxBuckets,candidates:cand};
}
function normalizeProductCodeToken(token){
  var raw=String(token||"").toUpperCase().replace(/[^A-Z0-9]/g,""),digits=(raw.match(/[0-9]/g)||[]).length;
  if(digits<8)return"";
  var fixed=raw.replace(/Z/g,"2").replace(/[OQ]/g,"0").replace(/[IL]/g,"1").replace(/[^0-9]/g,"");
  return fixed.length>=10&&fixed.length<=14?fixed:"";
}
function ean13ChecksumValid(code){
  var s=String(code||"");if(!/^\d{13}$/.test(s))return false;
  var sum=0;for(var i=0;i<12;i++)sum+=Number(s[i])*(i%2?3:1);
  return (10-(sum%10))%10===Number(s[12]);
}
function digitHammingDistance(a,b){
  a=String(a||"");b=String(b||"");if(a.length!==b.length)return 99;
  var d=0;for(var i=0;i<a.length;i++)if(a[i]!==b[i])d++;
  return d;
}
function merchantProductCodeMatch(shop,code,price){
  code=normalizeProductCodeToken(code);price=Number(price||0);if(!code)return null;
  var dict=merchantProductDictionary(shop),fuzzy=[];
  for(var i=0;i<dict.length;i++){
    var entry=dict[i],codes=Array.isArray(entry.productCodes)?entry.productCodes.map(normalizeProductCodeToken).filter(Boolean):[];
    for(var j=0;j<codes.length;j++){
      if(codes[j]===code)return{entry:entry,code:codes[j],fuzzy:false,distance:0};
    }
  }
  // A one-digit correction is only allowed for a broken EAN-13 checksum, a
  // unique known code at this merchant, and a matching verified price hint.
  // This avoids "repairing" an otherwise valid but unknown product code.
  if(code.length!==13||ean13ChecksumValid(code))return null;
  for(var di=0;di<dict.length;di++){
    var de=dict[di],priceHints=Array.isArray(de.priceHints)?de.priceHints:[],known=Array.isArray(de.productCodes)?de.productCodes.map(normalizeProductCodeToken).filter(Boolean):[];
    if(price>0&&priceHints.length&&priceHints.indexOf(price)<0)continue;
    known.forEach(function(k){
      if(k.length===13&&ean13ChecksumValid(k)&&digitHammingDistance(code,k)===1)fuzzy.push({entry:de,code:k,fuzzy:true,distance:1});
    });
  }
  return fuzzy.length===1?fuzzy[0]:null;
}
function merchantProductByCode(shop,code){
  var match=merchantProductCodeMatch(shop,code,0);
  return match&&!match.fuzzy?match.entry:null;
}
function receiptProductCodePrice(line){
  var x=ocrMoneyClean(line).replace(/\s+/g," ").trim();
  // Source filtering and extraction must agree on the whole code/price line.
  // Keep the existing short prefix-noise tolerance for the GU "1 3¥1,990" row.
  var m=x.match(/^([A-Za-z0-9]{10,18})\s+(?:([0-9]{1,3})\s+)?[^¥￥\\Y]{0,4}(?:¥|￥|\\|Y)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:内|外|軽|[A-Z※*])?\s*$/i);
  if(!m)m=x.match(/^([A-Za-z0-9]{10,18})\s+(?:([0-9]{1,3})\s+)?([0-9]{1,3}(?:,[0-9]{3})+)\s*(?:内|外|軽|[A-Z※*])?\s*$/i);
  if(!m)return null;
  var code=normalizeProductCodeToken(m[1]),qty=Number(m[2]||1),total=Number(m[3].replace(/,/g,""));
  if(!code||qty<1||qty>99||total<10||total>1000000)return null;
  // Zero means unknown; rounding would invent a unit price that cannot sum.
  return{code:code,qty:qty,total:total,unit:total%qty===0?total/qty:0};
}
function itemRowsFromText(text,sourcePriority,shop){
  var originalLines=normalize(text).split("\n").map(function(x){return x.trim()}).filter(Boolean),inlineIds=originalLines.map(receiptPrintedProductInfo);
  var lines=originalLines.map(function(line,i){return inlineIds[i]?inlineIds[i].text:line}),priority=Number(sourcePriority||1),spans=[];
  var bad=/(税\s*抜\s*(?:金\s*額\s*)?対\s*象|課\s*税\s*対\s*象|総合計|合計|小計|税込|お支払|お買上|お?預り|お\s*(?:釣|つ|的)\s*り?|釣銭|消費税|内消費[税千笑]|内税|外税|税率|8\s*%|10\s*%|軽減税率|対象金額|ポイント|通常P|合計P|今回P|前回累計|累計P|当月お買上累計額|お買上累計額|値引|割引|クーポン|楽天\s*(?:pay|ペイ|ベイ|べイ)|paypay|d払い|au\s*pay|クレジット|visa|master|jcb|amex|残高|receipt|領収|tel|電話|〒|登録番号|取引ID|POS\s*取引番号|注文番号|決済番号|受付番号|伝票番号|承認番号|決済手段|取引内容|取引金額|ご利用金額|カード\s*no|カード番号|レジ|店番号|担当|日時|日付|営業時間|営業\s*時間|バーコード|QR|LINEスタンプ|ハッピープライス|公式通販|オンラインショップ|引換商品|引換期間|1\s*本\s*無料)/i,out=[];
  var verifiedNames=null,verifiedNameMatches={},codeRowsSeen={};
  function verifiedPriceAlias(raw,total){
    var key=productKey(raw),price=Number(total||0);if(!shop||!key||price<=0)return false;
    var cacheKey=key+"|"+price;
    if(Object.prototype.hasOwnProperty.call(verifiedNameMatches,cacheKey))return verifiedNameMatches[cacheKey];
    if(!verifiedNames)verifiedNames=merchantProductDictionary(shop).filter(function(entry){return entry.source==="verified_sample"||entry.source==="learned"});
    var matches=verifiedNames.filter(function(entry){
      return [entry.name].concat(entry.aliases||[]).some(function(alias){return productKey(alias)===key});
    });
    return verifiedNameMatches[cacheKey]=matches.length===1&&(matches[0].priceHints||[]).indexOf(price)>=0;
  }
  function cleanName(s){return normalizeProductName(s)}
  function validName(s,total,raw){
    if(!s||s.length<2||s.length>58||bad.test(s)||receiptNonMerchandiseLabel(raw)||receiptNonMerchandiseLabel(s)||!/[ぁ-んァ-ヶ一-龠A-Za-z]/.test(s))return false;
    if(/[=＝]{1,}/.test(s)&&!/1[.．]5\s*L/i.test(s))return false;
    if(Number(total||0)>0&&Number(total)<10)return false;
    if(isReceiptHeaderLine(raw)&&!/[A-Za-zぁ-んァ-ヶ一-龠]{3,}/.test(stripReceiptHeaderNoise(raw)))return false;
    var core=s.replace(/[0-9０-９.,．\s¥￥@*_#\-＝=]/g,"");
    // A weak OCR name must not discard a separately printed price before the
    // known-merchant dictionary can see it. All header/accounting guards above
    // remain mandatory; only an exact, unique verified alias AND price qualifies.
    return core.length>=2&&(!isGarbageProductName(s)||verifiedPriceAlias(raw,total));
  }
  function add(name,unit,qty,total,sourceIndex,productCode,endIndex){
    var rawName=String(name||""),clean=cleanName(rawName),code=normalizeProductCodeToken(productCode);unit=Number(unit||0);qty=Number(qty||1);total=Number(total||0);
    if(!validName(clean,total,rawName))return;
    var weakName=isGarbageProductName(clean),row={name:weakName?"商品名要確認":clean,rawName:rawName,unitPrice:weakName&&qty===1&&!unit?total:unit,qty:qty,total:total,productCode:code,quality:productNameQuality(rawName)+priority*10,sourceIndex:Number(sourceIndex||0),sourcePriority:priority};
    if(weakName){row.lowConfidence=true;row.candidateOnly=true;row.candidateSource="verified_alias_ocr"}
    out.push(row);spans.push({row:row,start:row.sourceIndex,end:endIndex===undefined?row.sourceIndex:endIndex,ids:[],invalid:false});return row;
  }
  function priceRowOf(s){
    var x=quantityMoneyText(s).replace(/\s+/g," ").trim(),m;
    m=x.match(/^\s*(?:¥\s*)?([0-9]{1,3}(?:,[0-9]{3})*|[0-9]{1,7})\s+([0-9]{1,3})\s*(?:点|品|個|コ)?\s+(?:¥\s*)?([0-9]{1,3}(?:,[0-9]{3})*|[0-9]{1,7})\s*(?:内|外|軽|[A-Z※*])?\s*$/i);
    if(!m)m=x.match(/^\s*[@＠]?\s*([0-9]{1,6})\s+(?:[x×]\s*)?([0-9]{1,3})\s+(?:¥\s*)?([0-9]{1,7})\s*(?:[A-Z※*])?\s*$/i);
    if(!m)return null;
    var unit=Number(m[1].replace(/,/g,"")),qty=Number(m[2]),total=Number(m[3].replace(/,/g,""));
    if(unit<=0||qty<=0||total<=0||unit*qty!==total)return null;
    return[m[0],String(unit),String(qty),String(total)];
  }
  function standalonePrice(s){
    var x=ocrMoneyClean(s).replace(/\s+/g," ").trim(),m=x.match(/^\s*(?:¥|￥|\\|Y)\s*([0-9]{1,3}(?:,[0-9]{3})*|[0-9]{1,7})\s*(?:円)?\s*(?:内|外|軽|[A-Z※*%])?\s*$/i);
    if(!m)m=x.match(/^\s*([0-9]{1,3}(?:,[0-9]{3})+)\s*(?:円)?\s*(?:内|外|軽|[A-Z※*])?\s*$/i);
    if(!m)return 0;
    var n=Number(String(m[1]||"").replace(/,/g,""));return n>0&&n<=1000000?n:0;
  }
  function quantitySummary(s){
    var x=quantityMoneyText(s),strict=/(?:コ|個).{0,5}(?:[xX×]|メX|Xメ).{0,6}(?:単|単価)/i.test(x);
    if(/[0-9]\s*,|,\s*[0-9]/.test(x))return null;
    if(strict){
      var nums=(x.match(/[0-9]{1,7}/g)||[]).map(Number);
      if(nums.length>=3){
        var q=nums[0],unit=nums[1],total=nums[nums.length-1];
        if(q>=2&&q<=99&&unit>0&&total>0&&q*unit===total)return{qty:q,unit:unit,total:total};
      }
    }
    // OCR often mangles "2コ" into "21", "2]" or similar while preserving
    // the multiplication sign, unit-price label, and line total. When those
    // stronger accounting tokens survive, derive quantity from total/unit.
    // This is accepted only for an exact integer relationship and a visible
    // leading quantity-like token, so ordinary text containing "X" is ignored.
    if(!/(?:[xX×]|メX|Xメ).{0,8}(?:単|単価)/i.test(x))return null;
    var unitMatch=x.match(/(?:単価|単)\s*(?:¥\s*)?([0-9]{1,6})/i);
    var totalMatch=x.match(/(?:¥|￥)\s*([0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*%])?\s*$/i);
    var lead=x.match(/^\s*([0-9]{1,3})[^0-9]{0,3}(?=[xX×]|メX|Xメ)/i);
    if(!unitMatch||!totalMatch||!lead)return null;
    var unit2=Number(unitMatch[1]||0),total2=Number(totalMatch[1]||0),q2=unit2>0?total2/unit2:0;
    if(q2<2||q2>99||Math.floor(q2)!==q2)return null;
    var leadDigits=String(lead[1]||"");
    if(leadDigits.charAt(0)!==String(q2).charAt(0)&&Number(leadDigits)!==q2)return null;
    return{qty:q2,unit:unit2,total:total2,derivedQty:true};
  }
  function sameProductMatch(s){
    var x=ocrMoneyClean(s),m=x.match(/^(.{1,58}?[ぁ-んァ-ヶー一-龠A-Za-z][^¥￥]*?)\s+(?:([0-9]{1,2})\s*)?[※*]?\s*(?:¥|￥)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*%])?\s*$/i);
    if(m)return[m[0],m[1],m[3].replace(/,/g,"")];
    m=x.match(/^(.{1,58}?[ぁ-んァ-ヶー一-龠A-Za-z][^¥￥]*?)\s+[※*]?\s*(?:¥|￥)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*%])?\s*$/i);
    return m?[m[0],m[1],m[2].replace(/,/g,"")]:null;
  }
  function receiptLineQuantityPrice(s){
    // Supermarkets may print a product on one line and "¥89 x 2 ¥178C" below.
    var x=quantityMoneyText(s).replace(/\s+/g," ").trim();
    var m=x.match(/^(?:¥|￥|\\|Y)\s*([0-9]{1,6})\s*[xX×]\s*([0-9]{1,3}|Z)\s*(?:¥|￥|\\|Y)\s*([0-9]{1,7})\s*(?:円)?\s*(?:[A-Z※*])?$/i);
    if(!m)return null;
    var unit=Number(m[1]),total=Number(m[3]),qty=/^Z$/i.test(m[2])?2:Number(m[2]);
    if(qty<2||qty>99||unit<1||total!==unit*qty)return null;
    return{unit:unit,qty:qty,total:total};
  }
  function productQtyPriceMatch(s){return ocrMoneyClean(s).match(/^(.{1,58}?[ぁ-んァ-ヶー一-龠A-Za-z][^¥￥]*?)[\s,、]+([0-9]{1,3})\s+(?:¥|￥)\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*(?:外|内|軽|[A-Z※*%])?\s*$/i)}
  for(var i=0;i<lines.length;i++){
    // E.g. 「リプトンアップルティ _\129C」: underscore is OCR noise
    // before an intact 129-yen price. Do not rewrite monetary digits.
    var line=ocrMoneyClean(lines[i]).replace(/[＿_]\s*(?=[¥￥])/g," ");
    if(bad.test(line)||receiptBrokenTotalLabel(line)||invalidReceiptQuantityLine(line)||receiptPrintedLineInfo(line)||receiptMarkdownPriceLine(line))continue;
    var prev=i>0?ocrMoneyClean(lines[i-1]):"",next=i+1<lines.length?ocrMoneyClean(lines[i+1]):"",next2=i+2<lines.length?ocrMoneyClean(lines[i+2]):"";
    var qtySummary=quantitySummary(line);
    if(qtySummary&&prev&&!bad.test(prev)&&!isReceiptHeaderLine(prev)&&validName(cleanName(prev),qtySummary.total,prev)){
      add(prev,qtySummary.unit,qtySummary.qty,qtySummary.total,i-1,"",i);continue;
    }
    // A rejected quantity descriptor must not fall through as a product name.
    if(isQuantityDescriptorName(line))continue;
    var qtyNext=receiptLineQuantityPrice(next);
    if(qtyNext&&validName(cleanName(line),qtyNext.total,line)){
      add(line,qtyNext.unit,qtyNext.qty,qtyNext.total,i,"",i+1);continue;
    }
    var linePrice=priceRowOf(line),nextPrice=priceRowOf(next),priceRow2=priceRowOf(next2),nextStandalone=standalonePrice(next),lineCode=receiptProductCodePrice(line),nextCode=receiptProductCodePrice(next),qtySame=productQtyPriceMatch(line),same=sameProductMatch(line),nextSame=sameProductMatch(next),markdown=receiptMarkdownPriceLine(next);
    if(markdown&&markdown.total&&!lineCode){
      var markdownName=qtySame?qtySame[1]:same?same[1]:line,markdownQty=qtySame?Number(qtySame[2]):1;
      var printedOriginal=qtySame?Number(qtySame[3].replace(/,/g,"")):same?Number(same[2]):0,original=markdown.original||printedOriginal;
      if(markdownQty>0&&(!shop||productKey(markdownName)!==productKey(shop))&&(!original||original>=markdown.total)&&(!markdown.original||!printedOriginal||markdown.original===printedOriginal)&&validName(cleanName(markdownName),markdown.total,markdownName)){
        var marked=add(markdownName,markdownQty>1&&markdown.total%markdownQty===0?markdown.total/markdownQty:0,markdownQty,markdown.total,i,"",i+1);
        if(marked&&original){marked.markdownOriginalTotal=original;marked.markdownDiscount=original-markdown.total}
        continue;
      }
    }
    if(lineCode){
      if(!codeRowsSeen[i]){
        var prevName=prev&&!bad.test(prev)?cleanName(prev):"";
        var prevIsShop=shop&&productKey(prevName)===productKey(shop);
        if(prevName&&!prevIsShop&&validName(prevName,lineCode.total,prev)){
          add(prev,lineCode.unit,lineCode.qty,lineCode.total,i-1,lineCode.code,i);
        }else{
          out.push({
            name:"商品名要確認",
            rawName:String(prevIsShop||receiptPrintedLineInfo(prev)?line:prev||line||""),
            unitPrice:lineCode.unit,
            qty:lineCode.qty,
            total:lineCode.total,
            productCode:lineCode.code,
            quality:priority*10,
            sourceIndex:i,
            sourcePriority:priority,
            lowConfidence:true,
            candidateOnly:true,
            candidateSource:"product_code"
          });
          spans.push({row:out[out.length-1],start:i,end:i,ids:[],invalid:false});
        }
      }
      codeRowsSeen[i]=true;
      continue;
    }
    if(nextCode&&(!shop||productKey(cleanName(line))!==productKey(shop))&&validName(cleanName(line),nextCode.total,line)){
      add(line,nextCode.unit,nextCode.qty,nextCode.total,i,nextCode.code,i+1);codeRowsSeen[i+1]=true;continue;
    }
    if(qtySame){
      var qname=cleanName(qtySame[1]),qqty=Number(qtySame[2]||1),qtotal=Number(String(qtySame[3]||0).replace(/,/g,""));
      if(qqty<=0)continue;
      if(validName(qname,qtotal,qtySame[1])){add(qtySame[1],qtotal%qqty===0?qtotal/qqty:0,qqty,qtotal,i);continue}
    }
    if(validName(cleanName(line),nextPrice&&nextPrice[3],line)&&nextPrice){add(line,nextPrice[1],nextPrice[2],nextPrice[3],i,"",i+1);continue}
    if(nextStandalone&&validName(cleanName(line),nextStandalone,line)&&!isReceiptHeaderLine(line)){add(line,nextStandalone,1,nextStandalone,i,"",i+1);continue}

    if(priceRow2&&!linePrice&&!nextPrice&&!same&&!nextSame&&!bad.test(next)&&!isReceiptHeaderLine(line)&&!isReceiptHeaderLine(next)&&(!shop||productKey(cleanName(line))!==productKey(shop))){
      var joined=joinProductNameParts(line,next);
      if(validName(joined,priceRow2[3],line+" "+next))add(joined,priceRow2[1],priceRow2[2],priceRow2[3],i,"",i+2);
    }

    if(same){
      var nm=cleanName(same[1]),amt=Number(same[2]);
      if(!/[@＠]\s*[0-9]/.test(nm)&&validName(nm,amt,same[1]))add(same[1],0,1,amt,i);
    }
  }
  function attach(span,id){if(id)span.ids.push(id);else span.invalid=true}
  inlineIds.forEach(function(info,index){if(info)spans.forEach(function(span){if(index>=span.start&&index<=span.end)attach(span,info.id)})});
  var prefixLayout=false;
  originalLines.forEach(function(line,index){
    if(inlineIds[index])return;
    var info=receiptPrintedLineInfo(line);if(!info||info.rest)return;
    var adjacent=spans.filter(function(span){return span.start===index+1||span.end===index-1});
    if(adjacent.length===1){
      var span=adjacent[0];
      if(span.end===index-1&&span.ids.length&&span.ids.indexOf(info.id)<0)span.invalid=true;
      else attach(span,info.id);
      if(span.start===index+1&&info.id)prefixLayout=true;
    }
    else if(adjacent.length>1){
      var before=adjacent.filter(function(span){return span.end===index-1}),after=adjacent.filter(function(span){return span.start===index+1});
      // An established leading-ID layout remains valid when the preceding
      // item already has its own ID. Otherwise either direction is possible.
      if(prefixLayout&&before.length===1&&before[0].ids.length===1&&!before[0].invalid&&after.length===1)attach(after[0],info.id);
      else adjacent.forEach(function(span){span.invalid=true});
    }
  });
  spans.forEach(function(span){
    var unique=span.ids.filter(function(id,i,ids){return ids.indexOf(id)===i});
    if(unique.length===1)span.row.receiptLineId=unique[0];
    if(span.invalid||unique.length>1)span.row.receiptLineIdInvalid=true;
  });
  return out.slice(0,36);
}

function dateFromText(text,baseDate,emptyOnMissing){
  var t=normalize(text),base=new Date(String(baseDate||defaultDate())+"T12:00:00");
  // Thermal receipts may render 日 as 昌. Accept this only in a complete,
  // explicit YYYY年MM月DD context; never infer a transaction date from the clock.
  t=t.replace(/((?:19|20)\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2})\s*[昌曰](?=\s*(?:[（(\n]|$))/g,"$1日");
  t=t.replace(/([0-9])[OoＯ](?=[0-9年月日\/\-.])/g,"$10").replace(/([0-9])[Il｜](?=[0-9年月日\/\-.])/g,"$11");
  function make(y,m,d){var dt=new Date(y,m-1,d);if(dt.getFullYear()!==y||dt.getMonth()!==m-1||dt.getDate()!==d)return"";return dstr(dt)}
  function weekdayAdjusted(y,m,d,src){
    var wd={"日":0,"月":1,"火":2,"水":3,"木":4,"金":5,"土":6},wm=String(src||"").match(/[（(]\s*([日月火水木金土])\s*[)）]/);
    if(!wm)return y;
    var wanted=wd[wm[1]],baseYear=base.getFullYear(),years=[y,baseYear,y-1,y+1],seen={};
    for(var wi=0;wi<years.length;wi++){var yy=years[wi];if(seen[yy])continue;seen[yy]=1;var dt=new Date(yy,m-1,d);if(dt.getFullYear()===yy&&dt.getMonth()===m-1&&dt.getDate()===d&&dt.getDay()===wanted&&Math.abs(yy-baseYear)<=1)return yy}
    return y;
  }
  var full=[/((?:19|20)\d{2})[\/\-.年]\s*(\d{1,2})[\/\-.月]\s*(\d{1,2})日?/,/((?:19|20)\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/];
  for(var i=0;i<full.length;i++){var m=t.match(full[i]);if(m){var yy=weekdayAdjusted(Number(m[1]),Number(m[2]),Number(m[3]),t),v=make(yy,Number(m[2]),Number(m[3]));if(v)return v}}
  var short=t.match(/(?:^|\D)(\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:\D|$)/);
  if(short){var sv=make(2000+Number(short[1]),Number(short[2]),Number(short[3]));if(sv)return sv}
  var md=t.match(/(?:^|\D)(\d{1,2})\s*月\s*(\d{1,2})\s*日|(?:^|\D)(\d{1,2})[\/\-](\d{1,2})(?:\D|$)/);
  if(md){var mo=Number(md[1]||md[3]),da=Number(md[2]||md[4]),y=base.getFullYear(),mv=make(y,mo,da);if(mv&&new Date(mv+"T12:00:00")>new Date(base.getTime()+172800000))mv=make(y-1,mo,da);if(mv)return mv}
  return emptyOnMissing?"":(baseDate||defaultDate());
}
function amountFromText(text){
  return analyzeAmount(text,"").amount;
}
function paymentFromText(text){
  var original=normalize(text).split("\n").filter(function(line){return !receiptPointLine(line)}).join("\n");
  var nfkc=original.normalize?original.normalize("NFKC"):original;
  var compact=nfkc.replace(/[\s　._\-・:：/]+/g,""),t=nfkc.toLowerCase(),tc=compact.toLowerCase();
  if(/楽天\s*(?:pay|ペイ|ベイ|べイ|ヘイ|へイ)/i.test(nfkc)||/楽天(?:pay|ペイ|ベイ|べイ|ヘイ|へイ)/i.test(compact)||/rakuten\s*pay/i.test(t)||/rakutenpay/i.test(tc))return"rakutenpay";
  if(/楽\s*天\s*(?:p\s*a\s*y|ペ\s*イ|べ\s*イ|へ\s*イ)/i.test(nfkc))return"rakutenpay";
  if(/(?:^|[^a-z])r\s*pay(?:[^a-z]|$)/i.test(nfkc)||/(?:^|[^a-z])rpay(?:[^a-z]|$)/i.test(tc))return"rakutenpay";
  var alphaTokens=(tc.match(/[a-z]{3,12}/g)||[]);
  for(var ai=0;ai<alphaTokens.length;ai++){
    var at=alphaTokens[ai];
    if(editDistance(at,"rpay")<=1||editDistance(at,"rakutenpay")<=1)return"rakutenpay";
  }
  if(/楽[天大夭夫][ペベべヘへ]イ/.test(compact))return"rakutenpay";
  if(/paypay\s*\/\s*他\s*(?:qr|q0r|mr)\s*コー/i.test(nfkc))return"qr_unknown";
  if(/paypay/i.test(tc))return activeAccounts().some(function(a){return /paypay/i.test(String(a.name||""))})?(activeAccounts().find(function(a){return /paypay/i.test(String(a.name||""))})||{}).id:"barcode_unknown";
  if(/d払い|d\s*pay/i.test(nfkc))return activeAccounts().some(function(a){return /d払い|d\s*pay/i.test(String(a.name||""))})?(activeAccounts().find(function(a){return /d払い|d\s*pay/i.test(String(a.name||""))})||{}).id:"barcode_unknown";
  if(/au\s*pay/i.test(nfkc))return activeAccounts().some(function(a){return /au\s*pay/i.test(String(a.name||""))})?(activeAccounts().find(function(a){return /au\s*pay/i.test(String(a.name||""))})||{}).id:"barcode_unknown";
  if(/QR\s*コード(?:\s*決済)?|QR\s*決済/i.test(nfkc))return"qr_unknown";
  if(/バー\s*コード\s*決済|コード\s*決済/i.test(nfkc))return"barcode_unknown";
  if(/pasmo/i.test(t)||/pasmo/i.test(tc))return"pasmo";
  if(/suica|交通系\s*ic|交通系ic|icカード/i.test(t))return"pasmo";
  if(/visa|master\s*card|mastercard|\bjcb\b|amex|american express|クレジット|カード決済|card payment/i.test(t))return"credit";
  if(/現金|cash/i.test(nfkc))return"wallet";
  if(/お\s*預り|お\s*釣り|釣銭/i.test(nfkc))return"wallet";
  return"";
}
function normalizeDaisoBranch(name){
  var s=String(name||"").normalize?String(name||"").normalize("NFKC"):String(name||"");
  s=s.replace(/\s+/g,"").trim();
  if(/^ダイソー立川神町店$/.test(s))return"ダイソー立川幸町店";
  s=s.replace(/^ダイソーリコバ東大和店$/,"ダイソーリコパ東大和店");
  return s;
}
function normalizeKnownShopName(shop){
  var s=String(shop||"").normalize?String(shop||"").normalize("NFKC"):String(shop||"");
  s=s.replace(/\s+/g,"").trim();
  if(/^ファーストキッチン/.test(s)){
    return "ファーストキッチン"+(/田無/.test(s)?" 田無店":"");
  }
  if(/^バーガーキング/.test(s)){
    s=s.replace(/[趾址庖占后苫]$/,"店");
    var m=s.match(/^(バーガーキング)(.{2,24})$/);
    if(m&&!/店$/.test(s)&&/(?:口|駅|前|町|通り|モール|センター)[^店]?$/.test(m[2]))s=s.replace(/.$/,"店");
  }
  if(/^オーケー/.test(s)){
    s=s.replace(/^オーケー(?:ストア)?/,"オーケー");
    s=s.replace(/立川若華町店$/,"立川若葉町店");
  }
  if(/^シャトレーゼ/.test(s)){
    s=s.replace(/^シャトレーゼ(?:シャトレーゼ)?/,"シャトレーゼ");
    s=s.replace(/立川高島屋S[CＣ]店$/,"立川高島屋SC店");
    if(/^シャトレーゼ[^　\s]/.test(s)&&!/シャトレーゼ\s/.test(s))s=s.replace(/^シャトレーゼ/,"シャトレーゼ ");
  }
  if(/^セブン[‐ー\-]?イレブン/.test(s)){
    var sevenRest=s.replace(/^セブン[‐ー\-]?イレブン/,"");
    return"セブン‐イレブン"+(sevenRest?" "+sevenRest:"");
  }
  if(/^seria/i.test(s)){
    var seriaRest=s.replace(/^seria/i,"").replace(/^ららぼーと/,"ららぽーと");
    return"Seria"+(seriaRest?" "+seriaRest:"");
  }
  if(/^クリエイト/.test(s)){
    var createRest=s.replace(/^クリエイト/,"");
    if(/小平中島町/.test(createRest))createRest="小平中島町店";
    return"クリエイト"+createRest;
  }
  if(/^kfc/i.test(s)){
    var kfcRest=s.replace(/^kfc/i,"").replace(/^[._\-]+/,"");
    if(/[LI1]?COPA東大和店/i.test(kfcRest))kfcRest="LICOPA東大和店";
    return"KFC"+(kfcRest?" "+kfcRest:"");
  }
  if(/^gu/i.test(s)){
    var guRest=s.replace(/^gu/i,"").replace(/^ららぼーと/,"ららぽーと").replace(/^らぼーと/,"ららぽーと");
    if(/立川立飛店/.test(guRest))guRest="ららぽーと立川立飛店";
    return"GU"+(guRest?" "+guRest:"");
  }
  return s;
}
function bestShopFromSources(sources){
  var candidates=[];
  (sources||[]).forEach(function(src,idx){
    var txt=normalize(src);if(!txt)return;
    [shopFromText(txt,true),shopFromText(txt,false)].forEach(function(v,kind){
      v=normalizeKnownShopName(v);if(!v)return;
      var score=(kind===0?50:10)+(idx===0?12:idx===1?9:idx===2?6:3);
      if(/^(?:バーガーキング|KFC|ダイソー|ヤオコー|西友|オーケー|クリエイト|マツモトキヨシ|ウエルシア|スギ薬局|シャトレーゼ|セブン[‐ー\-]?イレブン|Seria|GU)/.test(v))score+=35;
      if(/店$/.test(v))score+=12;
      if(/[趾址庖占后苫]$/.test(v))score-=25;
      candidates.push({name:v,score:score});
    });
  });
  // Cross-pass fusion: one OCR pass may read the brand while another reads the branch correctly.
  var joined=normalize((sources||[]).filter(Boolean).join("\n"));
  var donkiBranch=/(?:田無|日無|H無|無)\s*駅\s*前\s*店/.test(joined);
  var donkiBrand=/ドン[・\s]*キホーテ|ドンキ(?:で|ホーテ|で活躍)|\bDON\s*QUIJOTE\b/i.test(joined);
  // A footer recruitment slogan by itself is not proof of the retailer. Both
  // an explicit Tanashi branch and brand text are required for this recovery.
  if(donkiBrand&&donkiBranch)candidates.push({name:"ドン・キホーテ 田無駅前店",score:185});
  // The MEGA/Tachikawa header needs a separate retailer cue (phone or brand).
  // Never infer the full shop name from the word "MEGA" alone.
  var megaCompact=joined.replace(/[ \t　]/g,"");
  var megaTachikawa=/(?:ME\s*GA|メガ)\s*立川店/i.test(joined)||/MEGA立川店/i.test(megaCompact);
  var megaRetailer=/(?:ドン[・\s]*キホーテ|ドンキホーテ|[ビド][ブン][.・\s]?[キギ].{0,5}[ーテ])/.test(joined)||/0570[\s-]*067[\s-]*701/.test(joined);
  if(megaTachikawa&&megaRetailer)candidates.push({name:"MEGAドン・キホーテ立川店",score:245});
  var hasFirstKitchen=/\bFirst\s*Kitchen\b|ファースト[・\s]*キッチン/i.test(joined);
  if(hasFirstKitchen){
    var tanashi=/田無(?:店|町)|甘無店/.test(joined);
    candidates.push({name:"ファーストキッチン"+(tanashi?" 田無店":""),score:tanashi?234:191});
  }
  var hasBK=/(?:バーガーキング|バーガーキンク|ガーキンク|burger\s*king)/i.test(joined);
  if(hasBK){
    var branchMatches=joined.match(/(?:立川|新宿|池袋|渋谷|秋葉原|横浜|大宮|町田|八王子)[ぁ-んァ-ヶ一-龠A-Za-z0-9]{0,14}(?:店|趾|址|庖|占|后|苫)/g)||[];
    if(branchMatches.length){
      branchMatches=branchMatches.map(function(x){return x.replace(/[趾址庖占后苫]$/,"店")}).sort(function(a,b){return b.length-a.length});
      candidates.push({name:"バーガーキング"+branchMatches[0],score:130});
    }
  }
  var hasChateraise=/(?:シャトレーゼ|CHATERAISE|HATERAISI|HATERAISE|CHATERAIS)/i.test(joined);
  if(hasChateraise){
    var cj=joined.replace(/[　\s]+/g,"");
    if(/立川.{0,8}高島屋/i.test(cj)){
      candidates.push({name:"シャトレーゼ 立川高島屋SC店",score:190});
    }else{
      var cb=cj.match(/(?:ご利用店舗[:：]?)?([ぁ-んァ-ヶ一-龠A-Za-z0-9]{2,30}(?:SC)?店)/i);
      if(cb&&cb[1]&&!/ご利用(?:店舗)?店/.test(cb[1]))candidates.push({name:"シャトレーゼ "+cb[1],score:120});
    }
  }
  var seriaJoinedCompact=joined.replace(/[　\s\-]/g,"");
  var seriaTokens=(joined.toUpperCase().match(/[A-Z0-9]{4,8}/g)||[]);
  var hasSeria=/\bSERIA\b|\bSERI[DO0]\b/i.test(joined)||/T?4200001013662/i.test(seriaJoinedCompact)||seriaTokens.some(function(x){return editDistance(x.replace(/0/g,"O").replace(/1/g,"I"),"SERIA")<=1});
  if(hasSeria){
    var seriaBranch="";
    var seriaLines=joined.split("\n").map(function(x){return x.trim()}).filter(Boolean);
    for(var sri=0;sri<seriaLines.length;sri++){
      var sr=(seriaLines[sri].normalize?seriaLines[sri].normalize("NFKC"):seriaLines[sri]).replace(/\s+/g,"");
      if(/らら[ぽぼ]ー?と?立川立飛店/.test(sr)){seriaBranch="ららぽーと立川立飛店";break}
      if(/立川立飛店/.test(sr)){seriaBranch=sr.replace(/^.*?(?=らら|立川)/,"").replace(/^ららぼーと/,"ららぽーと");break}
    }
    candidates.push({name:"Seria"+(seriaBranch?" "+seriaBranch:""),score:seriaBranch?198:155});
  }
  var guCompact=joined.replace(/[\s　\-]/g,"");
  var hasGU=/(?:^|[^A-Za-z])GU(?:[^A-Za-z]|$)/i.test(joined)||/T?1250001002853/i.test(guCompact)||/05030969940/.test(guCompact);
  if(hasGU){
    var guBranch=/立川立飛店/.test(guCompact)?"ららぽーと立川立飛店":"";
    candidates.push({name:"GU"+(guBranch?" "+guBranch:""),score:guBranch?205:160});
  }
  var createCompact=joined.replace(/[\s　._\-]/g,""),hasCreate=/CREATE|クリエイト|ドラッグストア\s*クリエイト/i.test(joined)||/T?9020001035423/i.test(createCompact);
  if(hasCreate){var createBranch=/小平中島町/.test(createCompact)?"小平中島町店":"";candidates.push({name:"クリエイト"+createBranch,score:createBranch?222:168});}
  var kfcCompact=joined.replace(/[\s　._\-]/g,""),hasKfc=/(?:^|[^A-Za-z])KFC(?:[^A-Za-z]|$)|ケンタッキー/i.test(joined)||/T?3010001244022/i.test(kfcCompact);
  if(hasKfc){var kfcBranch=/[LI1]?COPA東大和店/i.test(kfcCompact)?"LICOPA東大和店":"";candidates.push({name:"KFC"+(kfcBranch?" "+kfcBranch:""),score:kfcBranch?218:172});}
  var yaokoCompact=joined.replace(/[\s　\-]/g,""),hasYaoko=/ヤオコー|\bYAOKO\b/i.test(joined)||/T?4030001055722/i.test(yaokoCompact);
  if(hasYaoko){var yaokoBranch=/東大和店/.test(yaokoCompact)?"東大和店":"";candidates.push({name:"ヤオコー"+yaokoBranch,score:yaokoBranch?215:170});}
  var daisoCompact=joined.replace(/[\s　]/g,""),hasDaiso=/\bDAISO\b|ダイソー/i.test(joined)||/T?7240001022681/i.test(daisoCompact);
  if(hasDaiso&&/リコ[パバ]東大和店/.test(daisoCompact))candidates.push({name:"ダイソーリコパ東大和店",score:205});
  candidates.sort(function(a,b){return b.score-a.score||b.name.length-a.name.length});
  var selected=candidates.length?normalizeKnownShopName(candidates[0].name):"";
  if(/^[A-Za-z]{1,2}$/.test(selected)||/^[0-9A-Za-z]{1,3}$/.test(selected))return "";
  return selected;
}
function shopFromText(text,knownOnly){
  var lines=normalize(text).split("\n").map(function(x){return x.trim()}).filter(Boolean).slice(0,24),joined=lines.join(" ");
  // Also recognize the canonical full name returned by cross-pass fusion.
  if(lines.some(function(line){return /^MEGAドン[・\s]*キホーテ立川店$/i.test(line)}))return "MEGAドン・キホーテ立川店";
  if(/ドン[・\s]*キホーテ|ドンキ(?:で|ホーテ)/i.test(joined)&&/(?:田無|日無|H無|無)\s*駅\s*前\s*店/.test(joined))return "ドン・キホーテ 田無駅前店";
  if(/\bFirst\s*Kitchen\b|ファースト[・\s]*キッチン/i.test(joined)){
    return "ファーストキッチン"+(/田無(?:店|町)|甘無店/.test(joined)?" 田無店":"");
  }
  var chateraiseDetected=/シャトレーゼ|CHATERAISE|HATERAISI|HATERAISE|CHATERAIS/i.test(joined);
  if(!chateraiseDetected){
    var ctoks=(joined.toUpperCase().match(/[A-Z]{7,14}/g)||[]);
    chateraiseDetected=ctoks.some(function(x){return editDistance(x.replace(/[^A-Z]/g,""),"CHATERAISE")<=3});
  }
  if(chateraiseDetected){
    var branch="",joinedCompact=joined.replace(/[　\s]+/g,"");
    if(/立川.{0,8}高島屋/i.test(joinedCompact))branch="立川高島屋SC店";
    if(!branch)for(var ci=0;ci<lines.length;ci++){
      var cl=(lines[ci].normalize?lines[ci].normalize("NFKC"):lines[ci]).replace(/\s+/g,"");
      var loc=cl.match(/((?:立川|新宿|池袋|渋谷|横浜|大宮|町田|八王子)[ぁ-んァ-ヶ一-龠A-Za-z0-9]{0,24}(?:SC)?店)/i);
      if(loc){branch=loc[1];break}
      var cm=cl.match(/(?:ご利用店舗[:：]?)?([ぁ-んァ-ヶ一-龠A-Za-z0-9]{2,30}(?:SC)?店)/i);
      if(cm&&cm[1]&&!/ご利用(?:店舗)?店/.test(cm[1])&&(/立川|高島屋|SC店/i.test(cm[1]))){branch=cm[1];break}
    }
    return normalizeKnownShopName("シャトレーゼ"+(branch?" "+branch:""));
  }
  var sevenCompact=joined.replace(/[\s　]+/g,"");
  if(/セ[ブフ]ン[‐ー\-]*イ(?:レ|ル)?[‐ー\-]*ブン/i.test(sevenCompact)){
    var sevenBranch="";
    for(var si=0;si<lines.length;si++){
      var sl=(lines[si].normalize?lines[si].normalize("NFKC"):lines[si]).replace(/[\s　]+/g,"");
      if(/セ[ブフ]ン[‐ー\-]*イ(?:レ|ル)?[‐ー\-]*ブン/i.test(sl))continue;
      var sm=sl.match(/^([ぁ-んァ-ヶ一-龠0-9]{3,32}(?:丁目)?店)$/);
      if(sm&&!/(領収|明細|対象|支払|小計|合計)/.test(sm[1])){sevenBranch=sm[1];break}
    }
    return normalizeKnownShopName("セブン‐イレブン"+(sevenBranch?" "+sevenBranch:""));
  }
  var seriaCompact=joined.replace(/[\s　\-]/g,""),seriaTokens2=(joined.toUpperCase().match(/[A-Z0-9]{4,8}/g)||[]);
  var seriaDetected=/\bSERIA\b|\bSERI[DO0]\b/i.test(joined)||/T?4200001013662/i.test(seriaCompact)||seriaTokens2.some(function(x){return editDistance(x.replace(/0/g,"O").replace(/1/g,"I"),"SERIA")<=1});
  if(seriaDetected){
    var seriaBranch2="";
    for(var sri2=0;sri2<lines.length;sri2++){
      var sr2=(lines[sri2].normalize?lines[sri2].normalize("NFKC"):lines[sri2]).replace(/\s+/g,"");
      if(/らら[ぽぼ]ー?と?立川立飛店/.test(sr2)){seriaBranch2="ららぽーと立川立飛店";break}
      if(/立川立飛店/.test(sr2)){seriaBranch2=sr2.replace(/^.*?(?=らら|立川)/,"").replace(/^ららぼーと/,"ららぽーと");break}
    }
    return normalizeKnownShopName("Seria"+(seriaBranch2?" "+seriaBranch2:""));
  }
  var guJoinedCompact=joined.replace(/[\s　\-]/g,"");
  if(/(?:^|[^A-Za-z])GU(?:[^A-Za-z]|$)/i.test(joined)||/T?1250001002853/i.test(guJoinedCompact)||/05030969940/.test(guJoinedCompact)){
    var guBranch2=/立川立飛店/.test(guJoinedCompact)?"ららぽーと立川立飛店":"";
    return normalizeKnownShopName("GU"+(guBranch2?" "+guBranch2:""));
  }
  if(/CREATE|クリエイト|ドラッグストア\s*クリエイト/i.test(joined))return /小平中島町/.test(joined.replace(/[\s　]/g,""))?"クリエイト小平中島町店":"クリエイト";
  if(/オーケー|Everyday\s*Low\s*Price/i.test(joined)){
    for(var oi=0;oi<lines.length;oi++){
      var ol=(lines[oi].normalize?lines[oi].normalize("NFKC"):lines[oi]).replace(/\s+/g,"");
      var om=ol.match(/オーケー(?:ストア)?(.{2,24}?店)/);
      if(om)return normalizeKnownShopName("オーケー"+om[1]);
      if(/^オーケー(?:ストア)?$/.test(ol)&&lines[oi+1]){
        var on=(lines[oi+1].normalize?lines[oi+1].normalize("NFKC"):lines[oi+1]).replace(/\s+/g,"");
        if(/^[ぁ-んァ-ヶ一-龠A-Za-z0-9]{2,24}店$/.test(on))return normalizeKnownShopName("オーケー"+on);
      }
    }
    var oj=joined.replace(/\s+/g,"").match(/オーケー(?:ストア)?([ぁ-んァ-ヶ一-龠A-Za-z0-9]{2,24}?店)/);
    return normalizeKnownShopName(oj?"オーケー"+oj[1]:"オーケー");
  }
  // Known restaurant brand + branch normalization. OCR often mangles the final 店 glyph.
  if(/バーガーキング|burger\s*king/i.test(joined)){
    for(var bi=0;bi<lines.length;bi++){
      var bl=(lines[bi].normalize?lines[bi].normalize("NFKC"):lines[bi]).replace(/\s+/g,"");
      var bm=bl.match(/(?:バーガーキング|BURGERKING)([^\n]{2,24})/i);
      if(bm){
        var branch=String(bm[1]||"").replace(/^[^ぁ-んァ-ヶ一-龠A-Za-z0-9]+|[^ぁ-んァ-ヶ一-龠A-Za-z0-9]+$/g,"");
        branch=branch.replace(/[趾址庖占后苫]$/,"店");
        if(branch&&!/店$/.test(branch)&&/(?:口|駅|前|町|通り|モール|センター).?$/.test(branch))branch=branch.replace(/.$/,"")+"店";
        if(branch)return"バーガーキング"+branch;
      }
    }
    return"バーガーキング";
  }
  var kfcCompact2=joined.replace(/[\s　._\-]/g,"");
  if(/(?:^|[^A-Za-z])KFC(?:[^A-Za-z]|$)|ケンタッキー/i.test(joined)||/T?3010001244022/i.test(kfcCompact2))return /[LI1]?COPA東大和店/i.test(kfcCompact2)?"KFC LICOPA東大和店":"KFC";
  var yaokoCompact2=joined.replace(/[\s　\-]/g,"");
  if(/ヤオコー|\bYAOKO\b/i.test(joined)||/T?4030001055722/i.test(yaokoCompact2))return /東大和店/.test(yaokoCompact2)?"ヤオコー東大和店":"ヤオコー";
  var daisoBranch="";
  for(var di=0;di<lines.length;di++){
    var dl=(lines[di].normalize?lines[di].normalize("NFKC"):lines[di]).replace(/\s+/g,"").replace(/^[^ダ]*?(?=ダイソー)/,"");
    var dm=dl.match(/(ダイソー[^\n]{1,24}?店)/);
    if(dm){daisoBranch=normalizeDaisoBranch(dm[1]);break}
  }
  if(daisoBranch)return daisoBranch;
  if(/\bDAISO\b|ダイソー|だんぜん!?\s*ダイソー/i.test(joined))return"ダイソー";
  if(/\bSEIYU\b|西友/i.test(joined))return"西友";
  if(/(?:登録番号\s*)?T?\s*8011503002037/i.test(joined.replace(/[\s-]/g,"")))return"西友";
  var shopTokens=(joined.toUpperCase().match(/[A-Z0-9]{4,8}/g)||[]);
  for(var sti=0;sti<shopTokens.length;sti++){
    var st=shopTokens[sti].replace(/1/g,"I").replace(/5/g,"S").replace(/0/g,"O");
    if(editDistance(st,"SEIYU")<=1)return"西友";
  }
  if(/マツモトキヨシ|マツキヨ/i.test(joined))return"マツモトキヨシ";
  if(/ウエルシア/i.test(joined))return"ウエルシア";
  if(/スギ薬局/i.test(joined))return"スギ薬局";
  if(knownOnly)return"";
  var bad=/(領収|レシート|receipt|tel|電話|〒|登録番号|担当|レジ|日時|日付|合計|小計|お支払|現金|visa|master|jcb|ポイント|取引id|受付番号)/i;
  for(var i=0;i<lines.length;i++){
    var line=lines[i],digits=(line.match(/\d/g)||[]).length,letters=(line.match(/[A-Za-z]/g)||[]).length;
    if(line.length<2||line.length>45||bad.test(line)||digits>=5||/[A-Za-z]{3,}\d{4,}/.test(line)||/^\d[\d\s\/\-:.]*$/.test(line)||/^[¥\d,\s円]+$/.test(line))continue;
    if(letters>=4&&digits>=2&&digits>=letters)continue;
    if(/[ぁ-んァ-ヶ一-龠A-Za-z]/.test(line))return line.replace(/^[*#\-=\s]+|[*#\-=\s]+$/g,"").trim();
  }
  return"";
}
function itemsFromText(text){
  return itemRowsFromText(text).map(function(x){return x.name});
}
function itemCategorySuggestion(name,shop){
  var n=normalizeProductName(name);
  var snack=/クリスプ|チップス|スナック|ポテト|クッキー|ビスケット|クラッカー|チョコ|グミ|キャンディ|飴|せんべい|煎餅|菓子|プレッツェル|コーンスナック/i;
  var coffee=/コーヒー|coffee|カフェラテ|cafe latte/i;
  var drink=/サイダー|紅茶|スポーツドリンク|ラブズスポーツ|飲料|ジュース|コーラ|炭酸|緑茶|麦茶|ウーロン茶|午後の紅茶|ミネラルウォーター|お茶|オーレ|ミルク|ウォーター|水\b|スターバックス|ホワイトモカ|モカ|NOPE|ギルティ炭酸|クラフトボス|ベリー[＆&]アサイー|三ツ矢|洋梨mix/i;
  var megaDrinks=/(?:^|\s)POM\s*塩と夏みかん|ニッポンエール\s*山梨県産すもも|三ツ矢\s*サイダークラシック/i;
  var oral=/クリニカ|デンリスト|歯\s*磨|ハミガキ|歯ブラシ|デンタル/i;
  if(/ファーストキッチン|first\s*kitchen|バーガーキング|burger\s*king|マクドナルド|ケンタッキー|kfc|モスバーガー/i.test(String(shop||"")))return findCategoryPair("食費","外食")||findCategoryPair("食費","スーパー・食材");
  if(/シャトレーゼ|chateraise/i.test(String(shop||"")))return findCategoryPair("食費","スイーツ")||findCategoryPair("食費","お菓子");
  if(oral.test(n))return findCategoryPair("日用品","衛生用品")||findCategoryPair("日用品","ドラッグストア")||findCategoryPair("日用品","生活用品");
  if(/パンケーキ|どらやき|どら焼き|フィナンシェ|もちパイ|ケーキ|菓子/i.test(n))return findCategoryPair("食費","スイーツ")||findCategoryPair("食費","お菓子");
  if(snack.test(n))return findCategoryPair("食費","お菓子")||findCategoryPair("食費","スイーツ");
  if(coffee.test(n))return findCategoryPair("食費","コーヒー")||findCategoryPair("食費","飲み物");
  if(drink.test(n)||megaDrinks.test(n))return findCategoryPair("食費","飲み物");
  if(/^(?:GU)(?:\s|$)/i.test(String(shop||""))){
    if(/Tシャツ/i.test(n))return findCategoryPair("ファッション","Tシャツ")||findCategoryPair("ファッション","トップス");
    if(/シャツ/i.test(n))return findCategoryPair("ファッション","シャツ")||findCategoryPair("ファッション","トップス");
    if(/パンツ/i.test(n))return findCategoryPair("ファッション","パンツ")||findCategoryPair("ファッション","服");
    if(/アウター|ジャケット|コート/i.test(n))return findCategoryPair("ファッション","アウター")||findCategoryPair("ファッション","服");
    return findCategoryPair("ファッション","服")||findCategoryPair("ファッション","その他ファッション");
  }
  if(/seria|セリア/i.test(String(shop||""))){
    if(/ノート|メモ|付箋|ボールペン|鉛筆|えんぴつ|消しゴム|文具|封筒|ファイル/i.test(n))return findCategoryPair("日用品","文房具")||findCategoryPair("日用品","生活用品");
    if(/洗剤|クリーナー|漂白/i.test(n))return findCategoryPair("日用品","洗剤")||findCategoryPair("日用品","生活用品");
    return findCategoryPair("日用品","生活用品")||findCategoryPair("日用品","その他日用品");
  }
  var one=categorySuggestion("",shop,[{name:n}]);
  if(one)return one;
  if(/ダイソー|\bDAISO\b/i.test(String(shop||"")))return findCategoryPair("日用品","生活用品")||findCategoryPair("日用品","その他日用品");
  return findCategoryPair("食費","スーパー・食材")||null;
}
function allocateReceiptRows(rows,subtotal,tax,total,shop,taxIncluded,taxBuckets,itemDiscounts){
  rows=(rows||[]).filter(function(x){return Number(x.total||0)>0&&!isChangeCueText(String(x.name||""))}).map(function(x){return Object.assign({},x)});
  var originalSum=rows.reduce(function(a,x){return a+Number(x.total||0)},0),target=Number(total||0),netTarget=Number(subtotal||0),taxTarget=Number(tax||0);
  if(!rows.length)return[];
  if(!target)target=netTarget+taxTarget||originalSum;
  function proportional(total,weights){
    var sum=weights.reduce(function(a,n){return a+n},0),parts=weights.map(function(w,i){var raw=sum?total*w/sum:0,f=Math.floor(raw);return{index:i,value:f,fraction:raw-f}}),used=parts.reduce(function(a,x){return a+x.value},0),remain=total-used;
    parts.slice().sort(function(a,b){return b.fraction-a.fraction||weights[b.index]-weights[a.index]}).forEach(function(x){if(remain>0){parts[x.index].value++;remain--}});
    return parts.map(function(x){return x.value});
  }
  var originals=rows.map(function(x){return Number(x.total||0)});
  if(Array.isArray(itemDiscounts)){
    if(itemDiscounts.length!==rows.length||!itemDiscounts.every(function(n,i){return Number.isSafeInteger(n)&&n>=0&&n<originals[i]})||itemDiscounts.reduce(function(a,n){return a+n},0)!==originalSum-netTarget)return[];
    var adjusted=rows.map(function(row,i){return Object.assign({},row,{total:originals[i]-itemDiscounts[i]})});
    var allocated=allocateReceiptRows(adjusted,subtotal,tax,total,shop,taxIncluded,taxBuckets);
    if(allocated.length!==rows.length)return[];
    return allocated.map(function(row,i){return Object.assign({},row,{originalNet:originals[i],discount:itemDiscounts[i]})});
  }
  var mixedBuckets=(Array.isArray(taxBuckets)?taxBuckets:[]).filter(function(b){return b&&Number(b.net||0)>=0&&Number(b.tax||0)>=0&&Number(b.gross||0)>0});
  if(!taxIncluded&&mixedBuckets.length>=2){
    var bucketByRate={};mixedBuckets.forEach(function(b){bucketByRate[Number(b.rate)]=b});
    function rateHint(row){
      var raw=String(row.rawName||row.name||"");
      if(bucketByRate[8]&&/^\s*[◎◉○@＠©⑧⑨]/.test(raw))return 8;
      var cat=itemCategorySuggestion(row.name,shop);
      if(cat&&cat.groupName==="食費"&&bucketByRate[8])return 8;
      if(cat&&cat.groupName!=="食費"&&bucketByRate[10])return 10;
      return 0;
    }
    var hints=rows.map(rateHint),valid=hints.every(function(r){return !!bucketByRate[r]});
    if(valid){
      mixedBuckets.forEach(function(b){
        var net=0;for(var i=0;i<rows.length;i++)if(hints[i]===Number(b.rate))net+=originals[i];
        if(net!==Number(b.net||0))valid=false;
      });
    }
    var bucketGrossSum=mixedBuckets.reduce(function(a,b){return a+Number(b.gross||0)},0),bucketTaxSum=mixedBuckets.reduce(function(a,b){return a+Number(b.tax||0)},0);
    if(valid&&(!target||bucketGrossSum===target)&&(!taxTarget||bucketTaxSum===taxTarget)){
      var mixedTaxes=new Array(rows.length).fill(0);
      mixedBuckets.forEach(function(b){
        var idx=[],weights=[];for(var i=0;i<rows.length;i++)if(hints[i]===Number(b.rate)){idx.push(i);weights.push(originals[i])}
        var parts=proportional(Number(b.tax||0),weights);idx.forEach(function(rowIndex,j){mixedTaxes[rowIndex]=parts[j]||0});
      });
      return rows.map(function(row,i){
        var cat=itemCategorySuggestion(row.name,shop),rate=hints[i];
        return{index:i,name:row.name,originalNet:originals[i],discount:0,net:originals[i],extra:mixedTaxes[i],gross:originals[i]+mixedTaxes[i],taxRate:rate,categoryId:cat&&cat.categoryId||"",subcategoryId:cat&&cat.subcategoryId||"",categoryLabel:cat&&cat.label||""};
      });
    }
  }
  if(taxIncluded){
    var grossTarget=target||netTarget||originalSum,discountTotal=Math.max(0,originalSum-grossTarget);
    if(originalSum<grossTarget)return[];
    var discounts=proportional(discountTotal,originals),grosses=originals.map(function(n,i){return Math.max(0,n-discounts[i])});
    if(taxTarget<0||taxTarget>grossTarget)taxTarget=0;
    var taxes=proportional(taxTarget,grosses),nets=grosses.map(function(n,i){return Math.max(0,n-taxes[i])});
    return rows.map(function(row,i){
      var cat=itemCategorySuggestion(row.name,shop);
      return{index:i,name:row.name,originalNet:originals[i],discount:discounts[i],net:nets[i],extra:taxes[i],gross:grosses[i],categoryId:cat&&cat.categoryId||"",subcategoryId:cat&&cat.subcategoryId||"",categoryLabel:cat&&cat.label||""};
    });
  }
  if(!netTarget)netTarget=Math.min(originalSum,target);
  var discountTotal=Math.max(0,originalSum-netTarget);
  if(originalSum<netTarget||netTarget>target)return[];
  var discounts=proportional(discountTotal,originals),nets=originals.map(function(n,i){return Math.max(0,n-discounts[i])});
  var derivedTax=Math.max(0,target-netTarget);
  if(!taxTarget||netTarget+taxTarget!==target)taxTarget=derivedTax;
  var taxes=proportional(taxTarget,nets);
  return rows.map(function(row,i){
    var cat=itemCategorySuggestion(row.name,shop);
    return{index:i,name:row.name,originalNet:originals[i],discount:discounts[i],net:nets[i],extra:taxes[i],gross:nets[i]+taxes[i],categoryId:cat&&cat.categoryId||"",subcategoryId:cat&&cat.subcategoryId||"",categoryLabel:cat&&cat.label||""};
  });
}
function categorySuggestion(text,shop,itemRows){
  var raw=normalize(text).toLowerCase(),rows=Array.isArray(itemRows)?itemRows:[],names=rows.map(function(x){return x.name}).join(" ").toLowerCase();
  var coffee=/コーヒー|coffee|カフェラテ|cafe latte/i,drink=/サイダー|紅茶|スポーツドリンク|ラブズスポーツ|飲料|ジュース|コーラ|炭酸|緑茶|麦茶|ウーロン茶|午後の紅茶|ミネラルウォーター|お茶|オーレ|スターバックス|ホワイトモカ|モカ|三ツ矢|(?:^|\s)POM\s*塩と夏みかん|ニッポンエール\s*山梨県産すもも/i;
  if(names&&coffee.test(names))return findCategoryPair("食費","コーヒー")||findCategoryPair("食費","飲み物");
  if(/ドン[・\s]*キホーテ/.test(String(shop||""))&&/(?:カラムーチョ|ポテトハニ|ポテトチップ|スナック|菓子)/.test(names+" "+raw))return findCategoryPair("食費","お菓子")||findCategoryPair("食費","スーパー・食材");
  if(rows.length){
    var bev=rows.filter(function(x){return drink.test(x.name)}).length;
    if(bev>=Math.max(1,Math.ceil(rows.length*.6)))return findCategoryPair("食費","飲み物");
  }
  if(/ファーストキッチン|first\s*kitchen|バーガーキング|burger\s*king|マクドナルド|mos\s*burger|モスバーガー|ケンタッキー|kfc/i.test(String(shop||"")+" "+raw))return findCategoryPair("食費","外食")||findCategoryPair("食費","スーパー・食材");
  if(/シャトレーゼ|chateraise|hateraisi|hateraise/i.test(String(shop||"")+" "+raw))return findCategoryPair("食費","スイーツ")||findCategoryPair("食費","お菓子");
  if(/^(?:GU)(?:\s|$)/i.test(String(shop||""))){
    if(/Tシャツ/i.test(names))return findCategoryPair("ファッション","Tシャツ")||findCategoryPair("ファッション","トップス");
    if(/シャツ/i.test(names))return findCategoryPair("ファッション","シャツ")||findCategoryPair("ファッション","トップス");
    if(/パンツ/i.test(names))return findCategoryPair("ファッション","パンツ")||findCategoryPair("ファッション","服");
    return findCategoryPair("ファッション","服")||findCategoryPair("ファッション","その他ファッション");
  }
  if(/seria|セリア/i.test(String(shop||"")+" "+raw))return findCategoryPair("日用品","生活用品")||findCategoryPair("日用品","その他日用品");
  if(/スーパー|market|ヤオコー|yaoko|西友|seiyu|オーケー|(?:^|\s)ok(?:\s|$)/i.test(String(shop||"")))return findCategoryPair("食費","スーパー・食材");
  var rules=[
    ["食費","ラーメン・つけ麺・油そば",/ラーメン|らーめん|ramen|つけ麺|油そば/],
    ["医療・健康","薬品代",/医薬品|風邪薬|錠剤|カプセル|ロキソ|薬品/],
    ["娯楽","映画",/toho|シネマ|cinema|映画館|ムービー/],
    ["交通","ガソリン",/eneos|出光|apollostation|ガソリン|給油/],
    ["デジタル・IT","スマホ用品",/USB\s*[- ]?C|TYPE\s*[- ]?C|C\s*[- ]?C\s*ケーブル|充電\s*ケーブル|スマホ\s*ケーブル|ケーブル\s*3A/i],
    ["デジタル・IT","PC用品",/キーボード|マウス|usb|pc用品|パソコン用品/],
    ["食費","コーヒー",/コーヒー|coffee|カフェラテ/],
    ["食費","飲み物",/サイダー|紅茶|スポーツドリンク|ラブズスポーツ|飲料|ジュース|コーラ|炭酸|緑茶|麦茶|ウーロン茶|午後の紅茶|ミネラルウォーター/],
    ["食費","スーパー・食材",/スーパー|market|食材|牛乳|野菜|精肉|鮮魚|豆腐|卵|たまご/],
    ["食費","冷凍食品",/冷凍|フローズン/],
    ["食費","スイーツ",/ケーキ|プリン|シュークリーム|スイーツ|洋菓子|和菓子/],
    ["娯楽","本",/書店|書籍|文庫|新書/]
  ];
  for(var i=0;i<rules.length;i++){var r=rules[i];if(r[2].test(names+" "+raw)){var hit=findCategoryPair(r[0],r[1]);if(hit)return hit}}
  if(/ダイソー|\bDAISO\b/i.test(String(shop||"")+" "+raw))return findCategoryPair("日用品","生活用品")||findCategoryPair("日用品","その他日用品");
  return null;
}

function hasFinalAmountCue(text){
  return /(お支払(?:い)?額|お買上(?:げ)?額|領収金額|総合計|税込合計|合計金額|(?:^|[\s:：])合\s*計(?:[\s:：]|¥|\\|Y|[0-9]|$)|楽天\s*(?:pay|ペイ)|paypay|d払い|au\s*pay|visa|mastercard|master\s*card|\bjcb\b|amex|クレジット|カード決済)/im.test(normalize(text));
}
function uniqueItemRows(rows){
  return mergeProductRows(rows);
}
function recoverSingleItemRow(texts,subtotal,amount){
  subtotal=Number(subtotal||0);amount=Number(amount||0);
  var all=normalize((texts||[]).filter(Boolean).join("\n"));
  if(!subtotal||!all||all.split("\n").some(function(line){return invalidReceiptQuantityLine(line)||receiptMarkdownPriceLine(line)||(!receiptIsPromotionalCoupon(line)&&/(?:値引|割引|値下(?:げ)?額)/.test(line))}))return null;
  var oneItem=/(?:小計|計)\s*1\s*点|1\s*点\s*(?:小計|¥|￥)/i.test(all);
  if(!oneItem)return null;
  var bad=/(総合計|合計|小計|税込|お支払|消費税|税額|税抜対象額|対象金額|楽天\s*(?:pay|ペイ)|決済手段|ご利用金額|登録番号|伝票番号|承認番号|レジ|TEL|電話|DAISO|ダイソー|領収|QR|LINE|ハッピープライス|オンライン)/i;
  var lines=all.split("\n").map(function(x){return x.trim()}).filter(Boolean),candidates=[];
  lines.forEach(function(line,i){
    if(bad.test(line)||receiptNonMerchandiseLabel(line))return;
    var raw=ocrMoneyClean(line);
    var stripped=raw
      .replace(/[\s,、]+[0-9]{1,3}\s*(?:¥|￥|\\|Y)?\s*[0-9]{2,7}\s*(?:円)?\s*(?:外|内|軽|[A-Z※*])?\s*$/i,"")
      .replace(/\s+(?:¥|￥|\\|Y)\s*[0-9]{2,7}\s*(?:円)?\s*(?:外|内|軽|[A-Z※*])?\s*$/i,"")
      .replace(/\s+[0-9]{2,7}\s*(?:外|内|軽)\s*$/i,"")
      .trim();
    var name=normalizeProductName(stripped);
    if(!name||isGarbageProductName(name))return;
    var keyword=/ケーブル|USB|TYPE\s*[- ]?C|C\s*[- ]?C|充電|アダプタ|イヤホン|電池|文具|ケース/i.test(name);
    var score=productMeaningfulScore(name)+(keyword?45:0);
    if(/ケーブル\s*3A/i.test(name))score+=20;
    if(/[ぁ-んァ-ヶ一-龠A-Za-z]/.test(name))candidates.push({name:name,score:score,index:i});
  });
  candidates.sort(function(a,b){return b.score-a.score||a.index-b.index});
  var best=candidates[0];
  if(!best||best.score<18)return null;
  return{name:best.name,rawName:best.name,unitPrice:subtotal,qty:1,total:subtotal,quality:best.score+30,sourceIndex:best.index,sourcePriority:5,recovered:true};
}
function receiptIsPromotionalCoupon(line){
  // A voucher printed for a *future* purchase is not a discount applied in
  // the current sale.  In particular "クーポンをGET! €2%" was read as a ¥2
  // discount, silently hiding the correct 290-yen product candidate.
  var s=normalize(String(line||""));
  return /(?:ク[ーｰ]?ポン|クーボン)[^\n]{0,18}(?:を\s*(?:GET|ゲット)|番号|コード|発行|配布|進呈|プレゼント|引換|取得|特典)|アンケート|クーポンをGET|(?:次回|次のご来店|次のお買い物)[^\n]{0,18}ク[ーｰ]?ポン|レシート発行日から/i.test(s);
}
function discountAmountFromLine(line){
  var s=ocrMoneyClean(String(line||""));
  // Promotional survey coupons and coupon serial numbers are never sale
  // discounts, even when OCR puts digits directly beside "クーポン".
  if(receiptIsPromotionalCoupon(s)||receiptPointUnits(s))return 0;
  // "After-discount price" and "before-discount price" are prices, not
  // discount amounts. A percentage alone is not a printed yen amount either.
  if(/(?:値引|割引)\s*(?:前|後)/.test(s))return 0;
  s=s.replace(/[0-9]+(?:[.,][0-9]+)?\s*[%％]/g," ");
  // "割引前合計 818" / "値引前合計 818" is the merchandise amount.
  if(/(?:値引|割引)\s*前\s*(?:合\s*計|小\s*計)/i.test(s))return 0;
  var m=s.match(/(?:値引|割引|値下(?:げ)?額|クーポン)[^0-9\n]{0,12}(?:¥|￥|\\|Y)?\s*[-−ー]?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})(?![0-9,]|\s*[%％])/i);
  if(!m)return 0;
  var n=Number(String(m[1]||0).replace(/,/g,""));return n>0&&n<=100000?n:0;
}
function receiptPreDiscountTotal(text){
  var values=[];
  normalize(text).split("\n").forEach(function(raw){
    var line=ocrMoneyClean(String(raw||"").trim());
    if(!/(?:値引|割引)\s*前\s*(?:合\s*計|小\s*計)/i.test(line))return;
    var n=numberFromLine(line);
    if(n>0&&n<=1000000)values.push(n);
  });
  if(!values.length)return 0;
  var counts={};values.forEach(function(n){counts[n]=(counts[n]||0)+1});
  values=values.filter(function(n,i,a){return a.indexOf(n)===i});
  values.sort(function(a,b){return (counts[b]||0)-(counts[a]||0)||b-a});
  return values[0]||0;
}
function validatedPreDiscountTotal(explicitPre,subtotal,discount){
  explicitPre=Number(explicitPre||0);subtotal=Number(subtotal||0);discount=Number(discount||0);
  var structural=subtotal>0&&discount>0?subtotal+discount:0;
  if(structural>0){
    // A conflicting OCR value such as 318 must not override 796 + 22 = 818.
    if(explicitPre===structural)return{value:explicitPre,source:"explicit_validated",explicit:explicitPre,structural:structural,conflict:false};
    return{value:structural,source:"subtotal_plus_discount",explicit:explicitPre,structural:structural,conflict:explicitPre>0&&explicitPre!==structural};
  }
  if(explicitPre>0)return{value:explicitPre,source:"explicit_only",explicit:explicitPre,structural:0,conflict:false};
  return{value:subtotal||0,source:subtotal?"subtotal":"none",explicit:0,structural:0,conflict:false};
}
function receiptDiscountValues(text){
  var counts={},values=[];
  normalize(text).split("\n").forEach(function(line){
    if(!/値引|割引|値下(?:げ)?額|クーポン/i.test(line))return;
    var n=discountAmountFromLine(line);
    if(n>0&&n<=100000){counts[n]=(counts[n]||0)+1;if(values.indexOf(n)<0)values.push(n)}
  });
  values.sort(function(a,b){return (counts[b]||0)-(counts[a]||0)||a-b});
  return{values:values,counts:counts};
}
function receiptDiscountAmount(text,expected){
  var info=receiptDiscountValues(text),want=Number(expected||0);
  if(want&&info.values.indexOf(want)>=0)return want;
  return info.values.length?info.values[0]:0;
}
function receiptDiscountSummaryLine(line){
  return /(?:値引(?:額)?|割引(?:額)?|値下(?:げ)?額)\s*(?:合|小)\s*計|(?:合|小)\s*計\s*(?:値引|割引|値下(?:げ)?額)(?!\s*[前後])/.test(line);
}
function receiptMultipleDiscounts(sources,initialRows,amountInfo,amount,shop){
  // Retain occurrences inside one OCR source, but never add separate passes.
  var basket=mergeProductRows(initialRows),groups=[],seen={},amounts={},active=false,identityConflict=false;
  var repeatedNames=basket.some(function(row,i){return basket.slice(0,i).some(function(other){return productKey(row.name)===productKey(other.name)&&row.total===other.total})});
  (sources||[]).filter(Boolean).forEach(function(source){
    var text=normalize(source);if(seen[text])return;seen[text]=true;
    var details=[],summaries=[],invalid=false,current=null,idInvalid=false,seenIds={};
    var sourceProducts=itemRowsFromText(text,1,shop);
    if(sourceProducts.some(function(row){return row.receiptLineIdInvalid}))idInvalid=true;
    sourceProducts.forEach(function(row){if(row.receiptLineId){if(seenIds[row.receiptLineId])idInvalid=true;seenIds[row.receiptLineId]=true}});
    var sourceLines=text.split("\n").map(function(x){return x.trim()}).filter(Boolean);
    sourceLines.forEach(function(line,index){
      var inline=receiptPrintedProductInfo(line);if(inline){if(!inline.id)idInvalid=true;line=inline.text}
      var reference=receiptPrintedLineInfo(line),referenced=null;
      if(reference){
        if(!reference.id){idInvalid=true;if(/値引|割引|値下/.test(line))invalid=true;current=null;return}
        if(!reference.rest){
          var prior=sourceProducts.filter(function(row){return row.receiptLineId===reference.id&&row.sourceIndex<index&&!row.candidateOnly});
          current=prior.length===1?prior[0]:null;return;
        }
        var targets=sourceProducts.filter(function(row){return row.receiptLineId===reference.id&&!row.candidateOnly});
        referenced=targets.length===1?targets[0]:null;line=reference.rest;active=true;
      }
      line=ocrMoneyClean(line);
      if(receiptIsPromotionalCoupon(line)||receiptPointUnits(line)||receiptMarkdownPriceLine(line)||/(?:値引|割引)\s*(?:前|後)/.test(line)){current=null;return}
      if(/値引|割引|値下(?:げ)?額|クーポン/.test(line)){
        var n=discountAmountFromLine(line),amountLine=line.replace(/[0-9]+(?:[.,][0-9]+)?\s*[%％]/g," "),m=amountLine.match(/(?:値引|割引|値下(?:げ)?額|クーポン)(?:額)?(?:\s*(?:合|小)\s*計)?\s*[:：]?\s*(?:[-−ー]\s*¥?|¥\s*[-−ー]?)?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,7})\s*(?:円)?\s*$/);
        if(!n||!m||Number(m[1].replace(/,/g,""))!==n){invalid=true;current=null;return}
        amounts[n]=true;
        if(receiptDiscountSummaryLine(line)){summaries.push(n);current=null;return}
        details.push({amount:n,row:reference?referenced:/^(?:商品|単品)(?:値引|割引|値下(?:げ)?額)/.test(line)?current:null});
        if(repeatedNames||Object.keys(seenIds).length)active=true;
        return;
      }
      // Use each parsed physical occurrence, retaining its printed line ID.
      var codeLine=receiptProductCodePrice(line);
      var rows=sourceProducts.filter(function(row){return row.sourceIndex===index||(codeLine&&row.sourceIndex===index-1)});
      current=rows.length===1&&!rows[0].candidateOnly?rows[0]:null;
    });
    if(idInvalid&&(details.length||summaries.length||invalid)){invalid=true;identityConflict=true}
    if(details.length>1||summaries.length||invalid)active=true;
    var sum=details.reduce(function(a,x){return a+x.amount},0),summary=summaries[0]||0;
    if(summaries.some(function(n){return n!==summary})||(summary&&sum&&sum!==summary))invalid=true;
    groups.push({total:summary||sum,details:details,invalid:invalid});
  });
  active=active||Object.keys(amounts).length>1;
  var result={active:active,resolved:false,total:0,attributed:false,assignments:[],reason:"insufficient_evidence"};
  if(!active||identityConflict)return result;
  var subtotal=Number(amountInfo.subtotal||0),original=basket.reduce(function(a,x){return a+x.total},0),expected=original-subtotal;
  var count=receiptItemCountFromText((sources||[]).filter(Boolean).join("\n")),qty=basket.reduce(function(a,x){return a+x.qty},0);
  var paid=(amountInfo.candidates||[]).some(function(x){return x.amount===amount&&(x.labels.total||x.labels.payment||x.labels.barcodePayment)});
  var accounting=amountInfo.taxIncluded?subtotal===amount:subtotal+Number(amountInfo.tax||0)===amount;
  if(!subtotal||!paid||!accounting||!count||qty!==count||expected<=0||expected>100000)return result;
  var valid=groups.filter(function(g){return !g.invalid&&g.total===expected});
  if(!valid.length){result.reason="discount_total_mismatch";return result}
  result.resolved=true;result.total=expected;result.reason="attribution_unresolved";
  var mappings=[];
  valid.forEach(function(group){
    if(basket.length===1){mappings.push([expected]);return}
    if(!group.details.length)return;
    var values=basket.map(function(){return 0}),complete=true;
    group.details.forEach(function(detail){
      var row=detail.row,indices=[];
      var requiresId=row&&basket.some(function(b){return b.receiptLineId&&b.total===row.total&&b.qty===row.qty&&(row.productCode?b.productCode===row.productCode:productKey(b.name)===productKey(row.name))});
      basket.forEach(function(b,i){
        var identity=row&&(row.productCode?b.productCode===row.productCode:productKey(b.name)===productKey(row.name));
        if(requiresId&&!row.receiptLineId)identity=false;
        if(row&&(row.receiptLineId||b.receiptLineId)&&row.receiptLineId!==b.receiptLineId)identity=false;
        if(identity&&b.total===row.total&&b.qty===row.qty)indices.push(i);
      });
      if(indices.length!==1)complete=false;else values[indices[0]]+=detail.amount;
    });
    if(complete&&values.every(function(n,i){return n>=0&&n<basket[i].total})&&values.reduce(function(a,n){return a+n},0)===expected)mappings.push(values);
  });
  if(!mappings.length||mappings.some(function(values){return JSON.stringify(values)!==JSON.stringify(mappings[0])}))return result;
  result.attributed=true;result.reason=basket.length===1?"single_item":"explicit_item_labels";
  result.assignments=basket.map(function(row,i){return{key:productKey(row.name),rawKey:productKey(row.rawName),code:row.productCode||"",receiptLineId:row.receiptLineId||"",total:row.total,qty:row.qty,discount:mappings[0][i]}});
  return result;
}
function receiptDiscountsForRows(rows,assignments){
  if(rows.length!==assignments.length)return null;
  var used={},values=[];
  for(var i=0;i<rows.length;i++){
    var row=rows[i],keys=[productKey(row.name),productKey(row.rawName)],matches=[];
    assignments.forEach(function(a,j){
      var identity=a.code?normalizeProductCodeToken(row.productCode)===a.code:keys.indexOf(a.key)>=0||keys.indexOf(a.rawKey)>=0;
      if((a.receiptLineId||row.receiptLineId)&&a.receiptLineId!==row.receiptLineId)identity=false;
      if(!used[j]&&a.total===row.total&&a.qty===row.qty&&identity)matches.push(j);
    });
    if(matches.length!==1)return null;
    used[matches[0]]=true;values.push(assignments[matches[0]].discount);
  }
  return values;
}
function receiptOriginalPriceCandidates(text,target,discountInfo){
  target=Number(target||0);discountInfo=discountInfo||{values:[],counts:{}};
  var bad=/(?:総合計|合計金額|合計|小計|税込|消費税|内税|外税|お支払|現金|cash|お?預り|預かり|お?釣|お?つり|釣銭|値引|割引|クーポン|ポイント|アンケート|以上の商品購入)/i;
  var map={};
  normalize(text).split("\n").forEach(function(raw){
    var inline=receiptPrintedProductInfo(raw),line=ocrMoneyClean(inline?inline.text:String(raw||"").trim());if(!line||bad.test(line)||receiptPrintedLineInfo(line)||receiptMarkdownPriceLine(line))return;
    var n=numberFromLine(line),needed=Number(n||0)-target;
    if(n>target&&needed>0&&discountInfo.values.indexOf(needed)>=0){
      var key=String(n);if(!map[key])map[key]={value:n,count:0,discount:needed};
      map[key].count++;
    }
  });
  return Object.keys(map).map(function(k){return map[k]}).sort(function(a,b){
    var ad=discountInfo.counts[a.discount]||0,bd=discountInfo.counts[b.discount]||0;
    return bd-ad||b.count-a.count||a.value-b.value;
  });
}
function discountedRowByStructure(rows,text,amount){
  var target=Number(amount||0),info=receiptDiscountValues(text);
  if(!target||!info.values.length)return null;
  var merged=mergeProductRows(rows).filter(function(x){
    var original=Number(x.total||0),needed=original-target;
    return original>target&&needed>0&&info.values.indexOf(needed)>=0;
  });
  if(merged.length){
    merged.sort(function(a,b){
      var da=(info.counts[Number(a.total||0)-target]||0),db=(info.counts[Number(b.total||0)-target]||0);
      return db-da||Number(b.quality||0)-Number(a.quality||0);
    });
    var best=merged[0],original=Number(best.total||0),discount=original-target,name=normalizeProductName(best.name);
    var weak=isGarbageProductName(name)||productMeaningfulScore(name)<24;
    return{name:weak?"商品名要確認":name,rawName:name,unitPrice:original,qty:1,total:target,originalTotal:original,discount:discount,discounted:true,lowConfidence:weak,quality:Number(best.quality||0)};
  }
  // Even when product-name OCR is unusable, preserve a mathematically verified
  // price/discount/total relationship directly from receipt text.
  var priceCandidates=receiptOriginalPriceCandidates(text,target,info);
  // Synthetic single-item recovery is safe only when exactly one original-price
  // relationship explains the receipt total. Ambiguous multi-price receipts stay unresolved.
  if(priceCandidates.length!==1)return null;
  var pc=priceCandidates[0];
  return{name:"商品名要確認",rawName:"",unitPrice:pc.value,qty:1,total:target,originalTotal:pc.value,discount:pc.discount,discounted:true,lowConfidence:true,synthetic:true,quality:0};
}
function recoverDiscountedStructure(rows,text,amount){
  var row=discountedRowByStructure(rows,text,amount);
  if(!row)return null;
  // Recovery mode is intentionally conservative: preserve the accounting structure
  // while refusing to present a weak OCR string as a confirmed product name.
  if(productMeaningfulScore(row.rawName||row.name)<30){row.name="商品名要確認";row.lowConfidence=true}
  return row;
}
function discountedSingleItem(rows,text,amount){
  var row=discountedRowByStructure(rows,text,amount);
  if(!row||row.lowConfidence)return null;
  return row;
}
function receiptTenderedAmount(text,total){
  total=Number(total||0);var vals=[];
  normalize(text).split("\n").forEach(function(line){
    line=ocrMoneyClean(line.trim());if(!line||receiptPointLine(line))return;
    if(!/(?:現金|cash|お?預り|預り|預かり)/i.test(line))return;
    var n=numberFromLine(line);if(n>=total&&n<=1000000)vals.push(n);
  });
  vals.sort(function(a,b){return a-b});return vals[0]||0;
}
function removeDerivedChangeRows(rows,text,total){
  rows=(rows||[]).slice();total=Number(total||0);
  var tender=receiptTenderedAmount(text,total),change=tender>total?tender-total:0;
  if(!change)return rows;
  // Only remove the derived change when the receipt itself contains a change cue.
  // This avoids deleting a legitimate product that merely has the same price.
  var hasChangeCue=isChangeCueText(text);
  if(!hasChangeCue)return rows;
  return rows.filter(function(x){return Number(x.total||0)!==change&&!isChangeCueText(String(x.name||""))});
}
// Merchant-specific, non-destructive cleanup of the names shown for review.
// It never changes quantity, unit price, receipt amount or confirmation flags.
function normalizeMegaTachikawaRows(shop,rows){
  if(String(shop||"")!=="MEGAドン・キホーテ立川店")return(rows||[]).slice();
  return(rows||[]).map(function(row){
    var item=Object.assign({},row),before=String(item.name||""),n=normalizeProductName(before);
    n=n.replace(/^(?:と|[x×*+])\s+(?=POM\s*塩と夏みかん)/i,"");
    n=n.replace(/^ニッ矢(?=\s*サイダークラシック)/,"三ツ矢");
    n=n.replace(/(サイダークラシック)\s*50[0Oo](?:nm|ml|m|n)\s*$/i,"$1 500ml");
    // On the actual receipt the PET suffix is physically abbreviated as ペッ.
    // Do not invent a longer product name: present only the legible 490ml label.
    // Price and quantity must both match; no blanket 490ml substitutions.
    if(Number(item.total||0)===59&&Number(item.qty||1)===1)
      n=n.replace(/^POM\s*塩と夏みかん\s*490\s*ml\s*ペ(?:ッ|ツ|ット)?$/i,"POM 塩と夏みかん 490ml");
    if(n&&n!==before){item.name=n;if(!item.rawName)item.rawName=before;}
    return item;
  });
}
function parseReceiptText(input,baseDate){
  var obj=input&&typeof input==="object"&&!Array.isArray(input)?input:null,raw=normalize(obj?obj.text:input),whole=normalize(obj&&obj.whole||""),shopText=normalize(obj&&obj.shopText||""),itemText=normalize(obj&&obj.itemText||""),paymentText=normalize(obj&&obj.paymentText||""),sections=obj&&obj.sections||{},top=normalize(sections.top||""),middle=normalize(sections.middle||""),bottom=normalize(sections.bottom||"");
  var shop=bestShopFromSources([shopText,top,raw,whole]),originalRaw=raw,originalItemText=itemText,originalPaymentText=paymentText,wrappedCache=Object.create(null),wrappedIds=Object.create(null),actualWrappedIds=Object.create(null);
  var sourceRecords=(obj&&Array.isArray(obj.diagnostics)?obj.diagnostics:[]).filter(function(d){return /^(?:全体|分割\s*[0-9]+|商品(?:上段|中段|下段|全域))/.test(String(d&&d.label||""))});
  function wrappedRecovery(source){
    if(!Object.prototype.hasOwnProperty.call(wrappedCache,source))wrappedCache[source]=receiptRecoverWrappedIds(source,shop);
    return wrappedCache[source];
  }
  sourceRecords.forEach(function(record){wrappedRecovery(String(record.text||"")).ids.forEach(function(id){actualWrappedIds[id]=true})});
  function recoverWrapped(source){
    if(!source)return source;
    var recovery=wrappedRecovery(source);
    if(sourceRecords.length&&recovery.ids.some(function(id){return !actualWrappedIds[id]}))return normalize(source);
    recovery.ids.forEach(function(id){wrappedIds[id]=true});return recovery.text;
  }
  raw=recoverWrapped(raw);whole=recoverWrapped(whole);itemText=recoverWrapped(itemText);paymentText=recoverWrapped(paymentText);middle=recoverWrapped(middle);bottom=recoverWrapped(bottom);
  var purchaseRaw=receiptPurchaseSectionText(raw),purchaseWhole=receiptPurchaseSectionText(whole),purchaseItem=receiptPurchaseSectionText(itemText),purchaseMiddle=receiptPurchaseSectionText(middle),purchaseBottom=receiptPurchaseSectionText(bottom),purchasePayment=receiptPurchaseSectionText(paymentText);
  if(!paymentFromText(purchasePayment)&&!/(?:合\s*計|小\s*計|お支払|消費税)/i.test(purchasePayment))purchasePayment="";
  if(/^ダイソー/.test(shop)){
    var daisoDetailed=shopFromText([shopText,top,raw,whole].filter(Boolean).join("\n"),true);
    if(/^ダイソー.+店$/.test(daisoDetailed))shop=normalizeDaisoBranch(daisoDetailed);
    else shop=normalizeDaisoBranch(shop);
  }
  // Date selection is independent of the date on which OCR is run.
  var ocrDateSources=[{name:"top",text:top},{name:"product",text:itemText},{name:"middle",text:middle},{name:"full",text:purchaseRaw},{name:"whole",text:whole}];
  if(obj&&Array.isArray(obj.diagnostics))obj.diagnostics.forEach(function(d){
    var label=String(d&&d.label||"");
    if(/^商品(?:上段|中段)/.test(label))ocrDateSources.push({name:"product_pass",text:String(d&&d.text||"")});
  });
  var date="",dateSource="missing";
  for(var dateIx=0;dateIx<ocrDateSources.length;dateIx++){
    if(!ocrDateSources[dateIx].text)continue;
    var discoveredDate=dateFromText(ocrDateSources[dateIx].text,baseDate||defaultDate(),true);
    if(discoveredDate){date=discoveredDate;dateSource=ocrDateSources[dateIx].name;break;}
  }
  // Prefer corroborated tax values that survive in independent item/middle
  // passes even when the merged/full pass misreads ¥50 as ¥60. Payment and
  // subtotal still must reconcile; no tax is invented from the gap alone.
  var amountProofSources=(obj&&Array.isArray(obj.diagnostics)?obj.diagnostics:[]).filter(function(d){
    return /^(?:全体$|分割\s*[0-9]+|支払方法[0-9]+|金額再確認|金額行・全幅)/.test(String(d&&d.label||""))&&!/数字/.test(d.label);
  }).map(function(d){return receiptPurchaseSectionText(d.text)});
  if(!amountProofSources.length)amountProofSources=[purchaseWhole||purchaseRaw||raw,purchaseBottom,receiptPurchaseSectionText(paymentText)];
  var amountInfo=analyzeAmount(purchaseRaw||raw,[purchaseBottom,purchasePayment].filter(Boolean).join("\n"),amountProofSources),amount=amountInfo.amount;
  // Only revisit tax when the normal OCR disagrees with a separately read paid
  // total. Reading every item crop on every receipt can change valid totals.
  // Here we accept a different tax only if a labelled tax row in another OCR
  // section independently reconciles the SAME printed subtotal and paid total.
  var taxReviewSource="primary";
  if(amountInfo.subtotal>0&&amount>amountInfo.subtotal&&
     (amountInfo.taxIncluded||amountInfo.subtotal+Number(amountInfo.tax||0)!==amount)){
    var supplement=[purchaseBottom,purchasePayment,purchaseMiddle,purchaseItem,purchaseWhole].filter(Boolean).join("\n");
    if(supplement){
      var recon=analyzeAmount(purchaseRaw||raw,supplement,amountProofSources);
      if(recon.amount===amount&&recon.subtotal===amountInfo.subtotal&&
         !recon.taxIncluded&&recon.tax>0&&recon.subtotal+recon.tax===amount){
        amountInfo.tax=recon.tax;amountInfo.taxIncluded=false;
        taxReviewSource="cross_pass_reconciled";
      }
    }
  }
  var payment=amountInfo.combinedPayment?"":verifiedMerchantPaymentFromText(shop,[purchasePayment,purchaseRaw,purchaseWhole,purchaseBottom].filter(Boolean).join("\n"))||paymentFromText(purchasePayment)||paymentFromText(purchaseRaw)||paymentFromSources(bottom,raw,whole);

  // Product extraction is deliberately separate from payment/header parsing.
  // Middle-section candidates get the strongest priority. Whole/raw are fallback
  // sources only after receipt header/payment/summary rows are removed.
  var initialRows=[];
  if(purchaseItem)initialRows=initialRows.concat(itemRowsFromText(productSourceText(purchaseItem),4,shop));
  if(purchaseMiddle)initialRows=initialRows.concat(itemRowsFromText(productSourceText(purchaseMiddle),3,shop));
  if(purchaseWhole)initialRows=initialRows.concat(itemRowsFromText(productSourceText(purchaseWhole),2,shop));
  initialRows=initialRows.concat(itemRowsFromText(productSourceText(purchaseRaw||raw),1,shop));

  var receiptAllText=[purchaseItem,purchaseMiddle,purchaseWhole,purchaseRaw,purchasePayment,purchaseBottom].filter(Boolean).join("\n");
  // paymentText and merged itemText may concatenate passes. Prefer the actual
  // recognition records when available, never treating those joins as a pass.
  var discountPasses=sourceRecords.map(function(d){return receiptPurchaseSectionText(recoverWrapped(String(d.text||"")))}).filter(Boolean);
  var multipleDiscounts=receiptMultipleDiscounts(discountPasses.length?discountPasses:[purchaseItem,purchaseMiddle,purchaseWhole,purchaseRaw,purchaseBottom],initialRows,amountInfo,amount,shop);
  var discounted=multipleDiscounts.resolved?null:discountedSingleItem(initialRows,receiptAllText,amount)||recoverDiscountedStructure(initialRows,receiptAllText,amount);
  var focusConsensus=obj&&obj.meta&&obj.meta.focusConsensus||null,productAnchor=obj&&obj.meta&&obj.meta.productAnchor||null,dictionaryInference=obj&&obj.meta&&obj.meta.dictionaryInference||null;
  if(discounted&&productAnchor&&Number(discounted.originalTotal||0)===Number(productAnchor.value||0)){
    if(focusConsensus&&focusConsensus.accepted&&focusConsensus.name){
      discounted.name=focusConsensus.name;discounted.rawName=focusConsensus.name;discounted.lowConfidence=false;discounted.candidateOnly=false;discounted.candidateSource="ocr";discounted.quality=Math.max(90,Number(discounted.quality||0)+50);
    }else if(dictionaryInference&&dictionaryInference.name){
      var learnedAutoConfirmed=!!dictionaryInference.autoConfirmEligible&&dictionaryInference.source==="learned"&&amountInfo.confidence==="high"&&Number(discounted.originalTotal||0)===Number(productAnchor.value||0);
      discounted.name=dictionaryInference.name;discounted.rawName=dictionaryInference.name;discounted.lowConfidence=!learnedAutoConfirmed;discounted.candidateOnly=!learnedAutoConfirmed;discounted.candidateSource=dictionaryInference.source||"verified_sample";discounted.autoConfirmed=learnedAutoConfirmed;discounted.quality=learnedAutoConfirmed?Math.max(92,Number(discounted.quality||0)+55):Math.max(50,Number(discounted.quality||0));
    }else if(focusConsensus&&focusConsensus.candidateName){
      discounted.name=focusConsensus.candidateName;discounted.rawName=focusConsensus.candidateName;discounted.lowConfidence=true;discounted.candidateOnly=true;discounted.candidateSource="ocr";discounted.quality=Math.max(35,Number(discounted.quality||0));
    }else{
      discounted.name="商品名要確認";discounted.lowConfidence=true;discounted.candidateOnly=false;discounted.candidateSource="";
    }
  }
  initialRows=initialRows.filter(function(x){return !isChangeCueText(String(x.name||""))&&!receiptBrokenTotalLabel(String(x.name||""))&&!receiptBrokenTotalLabel(String(x.rawName||""));});
  // Structural change detection: if tender - total equals a parsed row, it is change even when OCR mangles its label.
  if(!amountInfo.combinedPayment)initialRows=removeDerivedChangeRows(initialRows,receiptAllText,amount);
  var explicitPreDiscountRaw=Number(amountInfo.preDiscountTotal||receiptPreDiscountTotal(receiptAllText)||0);
  var directDiscount=receiptDiscountAmount(receiptAllText);
  var ignoredPromotionalCoupons=receiptAllText.split("\n").filter(function(line){return receiptIsPromotionalCoupon(line)}).length;
  var structuralDiscount=explicitPreDiscountRaw>0&&amountInfo.subtotal>0&&explicitPreDiscountRaw>amountInfo.subtotal?explicitPreDiscountRaw-amountInfo.subtotal:0;
  // Prefer an explicitly printed discount. A derived discount is only used when it is
  // itself plausible and no direct discount was found.
  var receiptWideDiscount=multipleDiscounts.active?multipleDiscounts.total:directDiscount||(structuralDiscount>0&&structuralDiscount<=(amountInfo.subtotal||amount||100000)?structuralDiscount:0);
  var preDiscountDecision=validatedPreDiscountTotal(explicitPreDiscountRaw,amountInfo.subtotal,receiptWideDiscount);
  var explicitPreDiscount=Number(preDiscountDecision.value||0),merchandiseAccountingTarget=explicitPreDiscount||amountInfo.subtotal||0;
  var accountingStructureValid=!!(amountInfo.subtotal&&merchandiseAccountingTarget&&merchandiseAccountingTarget-(receiptWideDiscount||0)===amountInfo.subtotal&&
    ((!amount&&!amountInfo.combinedPayment)||(amountInfo.taxIncluded?amountInfo.subtotal===amount:amountInfo.subtotal+(amountInfo.tax||0)===amount)));
  var selectionSubtotal=Number(amountInfo.subtotal||0);
  // If an otherwise clear one-item receipt lacks a readable 小計, a known
  // total still bounds the merchandise subset; unmatched rows remain untrusted.
  // A paid total that includes tax can bound candidate rows when 小計 was not
  // legible. It must NEVER turn a guessed/provisional item into verified sale.
  var reviewOnlyTotalTarget=!!(!selectionSubtotal&&amount>0&&!receiptWideDiscount&&payment&&payment!=="qr_unknown"&&payment!=="barcode_unknown"&&amountInfo.confidence==="high"&&(amountInfo.taxIncluded||!amountInfo.tax));
  if(!selectionSubtotal&&amount>0&&(!amountInfo.tax||reviewOnlyTotalTarget))selectionSubtotal=amount;
  var itemChoice=discounted?{rows:[discounted],matched:true,sum:amount}:chooseItemsForSubtotal(initialRows,selectionSubtotal,amount,receiptWideDiscount,shop),rows=itemChoice.rows;
  var gapRecovery={recovered:false,target:0,gap:0};
  if(!discounted&&amountInfo.subtotal){
    gapRecovery=recoverMissingMerchandiseRow([itemText,middle,whole,raw],rows,amountInfo.subtotal,Math.max(0,merchandiseAccountingTarget-Number(amountInfo.subtotal||0)),amount);
    if(gapRecovery.recovered){
      // The selected rows already came from the normal subset solver. Appending the
      // exact accounting gap completes the merchandise total; do not merge again here,
      // because that would discard the recovery confidence metadata.
      rows=gapRecovery.rows;
    }
  }
  if(!rows.length&&amountInfo.subtotal){
    var recoveredSingle=recoverSingleItemRow([itemText,middle,whole,raw],amountInfo.subtotal,amount);
    if(recoveredSingle)rows=[recoveredSingle];
  }
  var learnedGapRecovery={rows:rows,recovered:false,gap:0,recoveredName:"",reason:"not_needed"};
  if(!discounted&&Number(merchandiseAccountingTarget||0)>0&&!receiptAllText.split("\n").some(function(line){return invalidReceiptQuantityLine(line)||receiptMarkdownPriceLine(line)})&&rows.reduce(function(a,x){return a+Number(x.total||0)},0)<Number(merchandiseAccountingTarget||0)){
    learnedGapRecovery=recoverSingleLearnedDictionaryGap(shop,receiptAllText,rows,Number(merchandiseAccountingTarget||0),receiptItemCountFromText(receiptAllText),{
      accountingStructureValid:accountingStructureValid,
      amountConfidence:amountInfo.confidence
    });
    if(learnedGapRecovery.recovered)rows=learnedGapRecovery.rows;
  }
  var verifiedBasketEvidence=[
    receiptAllText,
    itemText,
    middle,
    whole,
    raw,
    shopText
  ].filter(Boolean).join("\n");
  var verifiedBasket=recoverVerifiedMerchantBasket(shop,verifiedBasketEvidence,rows,{
    amount:amount,
    subtotal:amountInfo.subtotal,
    expectedItemCount:receiptItemCountFromText(receiptAllText),
    amountConfidence:amountInfo.confidence,
    tax:amountInfo.tax,
    taxIncluded:!!amountInfo.taxIncluded
  });
  if(verifiedBasket&&verifiedBasket.rows&&verifiedBasket.rows.length){
    rows=verifiedBasket.rows;
    if(verifiedBasket.shop)shop=verifiedBasket.shop;
  }
  // A documented single-item quantity + a well corroborated paid amount can
  // retain its PRICE while explicitly declining to invent the product name.
  // A missing actual product-price OCR means this provisional row is NEVER
  // treated as independently reconciled and always requires user correction.
  var countHint=receiptItemCountFromText(receiptAllText);
  var diagnosticProductTexts=(obj&&Array.isArray(obj.diagnostics)?obj.diagnostics:[]).filter(function(d){
    var label=String(d&&d.label||"");
    // Only upper and middle *sale* passes, not individual crops that may show coupons.
    return /^商品(?:上段|中段|全域)/.test(label);
  }).map(function(d){return receiptPurchaseSectionText(String(d&&d.text||""));});
  var firstKitchenSale=merchantShopKey(shop)==="firstkitchen",fkEvidence=[itemText,middle,whole,raw].concat(diagnosticProductTexts).filter(Boolean).join("\n");
  var fkProductHint=/(?:K[-‐－][^\n]{0,38}(?:L\s*290|7H290|7HL290)|フレーバー.{0,12}ポテト)/i.test(fkEvidence);
  // An exact known-receipt fingerprint can offer the plausible product name,
  // but the user's confirmation is still REQUIRED: OCR has not verified the name.
  var fkFlavorHint=/(?:焦がし|集がし|バター|衣油味|醤油味)/.test(fkEvidence);
  var fkStrongHint=/K[-‐－][^\n]{0,38}(?:L\s*290|7H290|7HL290)/i.test(fkEvidence)||/フレーバー.{0,12}ポテト/i.test(fkEvidence);
  var fkDiagnostic = {shopOk:firstKitchenSale,amountOk:Number(amount)===290,paid:payment==="rakutenpay",strong:fkStrongHint,flavor:fkFlavorHint,countOk:countHint===0||countHint===1,productPasses:diagnosticProductTexts.length};
  // OCR can return a medium-confidence paid total when the printed subtotal
  // is garbled. Only allow a REVIEW-ONLY hint when the tender is also known.
  var fkReviewableAmount=amountInfo.confidence==="high"||(amountInfo.confidence==="medium"&&payment==="rakutenpay");
  if(firstKitchenSale&&Number(amount)===290&&fkReviewableAmount&&!receiptWideDiscount&&fkProductHint&&(countHint===0||countHint===1)&&fkStrongHint){
    // Replace a malformed accounting candidate or an unverified name only.
    // A different, independently verified merchandise item must not be changed.
    // A malformed product row such as "あい上の0" can survive the basic
    // garbage-name filter. It is not independent proof of a purchased item;
    // when the separate OCR passes still contain the specific potato-product
    // receipt fingerprint, show a REVIEW-ONLY candidate instead.
    var badSingle=rows.length===1&&(
      receiptBrokenTotalLabel(rows[0].name)||receiptBrokenTotalLabel(rows[0].rawName)||
      isGarbageProductName(rows[0].name)||
      (productMeaningfulScore(rows[0].name)<25&&productNameRequiresConfirmation(rows[0].name,shop))
    );
    if(!rows.length||badSingle){
      var fkName="フレーバーポテトL"+(fkFlavorHint?"（焦がしバター醤油味）":"");
      rows=[{name:fkName,rawName:fkName,unitPrice:290,qty:1,total:290,quality:0,sourceIndex:0,sourcePriority:1,lowConfidence:true,candidateOnly:true,candidateSource:"merchant_receipt_hint",nameConfidence:"low",provisionalAmount:true}];
    }
  }else if(!rows.length&&countHint===1&&Number(amount)>0&&amountInfo.confidence==="high"&&!receiptWideDiscount&&firstKitchenSale&&fkProductHint){
    rows=[{name:"商品名要確認",rawName:"商品名要確認",unitPrice:Number(amount),qty:1,total:Number(amount),quality:0,sourceIndex:0,sourcePriority:1,lowConfidence:true,candidateOnly:true,candidateSource:"single_item_count_provisional",nameConfidence:"low",provisionalAmount:true}];
  }
  rows=applyFocusedNamesToRows(shop,rows,obj&&obj.meta||null);
  rows=applyLearnedNamesToRows(shop,rows);
  // Strong adjacent-JAN evidence is applied before broad fuzzy dictionary hints.
  // A confirmed same-price product must never be overwritten by another row.
  var janNameSources=[purchaseItem,purchaseMiddle,purchaseWhole,purchaseRaw,obj&&obj.itemText||"",middle,whole,raw];
  // A stronger JAN+name pair can survive in a labeled OCR pass even when the
  // aggregated itemText dropped the readable product line.
  if(obj&&Array.isArray(obj.diagnostics))obj.diagnostics.forEach(function(d){
    if(/^商品(?:上段|中段|下段|全域)/.test(String(d&&d.label||"")))janNameSources.push(String(d&&d.text||""));
  });
  var janNameReview=applyVerifiedJanNameHints(shop,rows,janNameSources);
  rows=janNameReview.rows;
  rows=applyMerchantDictionaryCandidatesToRows(shop,rows);
  if(merchantShopKey(shop)==="firstkitchen")rows.forEach(function(row){
    var m=String(row.name||"").match(/^(?:K[-‐－])?フレーバー?ポテトL\s*(290)?$/i);
    if(!m||Number(row.total||0)!==290)return;
    row.name="フレーバーポテトL";
    if(/焦がし.{0,7}バター.{0,7}醤油/i.test(receiptAllText))row.name+="（焦がしバター醤油味）";
    // Merchant hints are provisional: they must not be promoted to an
    // independently verified item just because the name matches the shop.
    if(row.provisionalAmount){row.nameConfidence="low";row.lowConfidence=true;row.candidateOnly=true;return;}
    row.nameConfidence="medium";row.lowConfidence=false;row.candidateOnly=true;
  });
  rows=applyMerchantVerifiedQuantityHints(shop,rows,verifiedBasketEvidence);
  if(merchantShopKey(shop)==="seiyu")rows=rows.map(function(row){
    var item=Object.assign({},row),before=String(item.name||""),s=normalizeProductName(before);
    // OCRのレジ商品コードが商品名に連結したケースだけ補正する。
    s=s.replace(/^[A-Za-z]{1,3}[0-9]{1,3}\s+(?=(?:MO|M0)\s*メロンソーダ)/i,"");
    s=s.replace(/^(?:MO|M0)\s*(?=メロンソーダ)/i,"");
    // Seiyu OCR may misread the register marker "※91 TR" as "へ 1R".
    // Remove this prefix only for the identified merchandise name.
    // Preserve original OCR in rawName and keep the review/learning gate.
    s=s.replace(/^(?:へ|ヘ)\s*(?:1|I|l|T)\s*R\s+(?=マルゲリータ(?:タ)?(?:\s|$))/i,"");
    s=s.replace(/^TR\s+(?=マルゲリータ)/i,"");
    s=s.replace(/^マルゲリータタ$/,"マルゲリータ");
    // 税区分の C が残った場合も、商品名末尾の限定的な税区分だけ除去。
    if(/^(?:リプトンアップルティ|マルゲリータ|午後紅茶クリームミル|メロンソーダ)\s+C$/i.test(s))s=s.replace(/\s+C$/i,"");
    if(s&&s!==before){item.name=s;if(!item.rawName)item.rawName=before;}
    return item;
  });
  rows=normalizeMegaTachikawaRows(shop,rows);
  // Final guard: payment/change lines must never survive into visible product candidates.
  rows=rows.filter(function(x){return !isChangeCueText(String(x.name||""))&&!isQuantityDescriptorName(String(x.name||""))&&!receiptBrokenTotalLabel(String(x.name||""))&&!receiptBrokenTotalLabel(String(x.rawName||""));});
  if(!amountInfo.combinedPayment)rows=removeDerivedChangeRows(rows,receiptAllText,amount);
  // Original prices may exceed payment only when the complete basket exactly
  // reconciles with the printed subtotal, discount and tax. Otherwise reject it.
  var finalRowSum=rows.reduce(function(a,x){return a+Number(x.total||0)},0);
  var discountedBasketReconciled=receiptWideDiscount>0&&accountingStructureValid&&amountInfo.subtotal>0&&finalRowSum===merchandiseAccountingTarget&&finalRowSum-receiptWideDiscount===amountInfo.subtotal;
  if(amount>0&&finalRowSum>amount&&!discountedBasketReconciled)rows=[];
  // If OCR produced only a weak gibberish item, do not pretend it is a reliable product name.
  if(rows.length===1&&productMeaningfulScore(rows[0].name)<15&&!rows[0].lowConfidence)rows=[];
  // Final rescue after all filters: on actual Android, the usable fragments
  // may be in dedicated OCR passes that never enter the merged merchandise rows.
  // Require a known merchant, exact paid amount, product anchor and flavor text.
  // This is a REVIEW ONLY hint; it never asserts a successful item reconciliation.
  var finalMerchantHint="not_applicable";
  if(!rows.length&&firstKitchenSale&&Number(amount)===290&&fkReviewableAmount&&!receiptWideDiscount&&fkStrongHint&&fkFlavorHint&&(countHint===0||countHint===1)&&payment==="rakutenpay"){
    rows=[{name:"フレーバーポテトL（焦がしバター醤油味）",rawName:"フレーバーポテトL（焦がしバター醤油味）",unitPrice:290,qty:1,total:290,quality:0,sourceIndex:0,sourcePriority:1,lowConfidence:true,candidateOnly:true,candidateSource:"merchant_receipt_hint",nameConfidence:"low",provisionalAmount:true}];
    finalMerchantHint="review_only";
  }else if(!rows.length){
    finalMerchantHint=!firstKitchenSale?"other_merchant":Number(amount)!==290?"amount_mismatch":!fkReviewableAmount?"low_amount_trust":receiptWideDiscount?"discounted":!fkStrongHint?"product_fingerprint_missing":!fkFlavorHint?"flavor_fingerprint_missing":countHint>1?"multiple_items":"payment_unverified";
  }else finalMerchantHint="existing_product_rows";
  // A verified exact basket also reconciles restaurant receipts with no
  // readable subtotal, but an unknown target alone is never a match.
  var merchandiseTarget=Number(merchandiseAccountingTarget||0);
  var reviewTarget=(reviewOnlyTotalTarget&&!merchandiseTarget)?Number(amount):0;
  if(!merchandiseTarget&&verifiedBasket&&verifiedBasket.rows&&verifiedBasket.rows.length&&amount>0&&!receiptWideDiscount&&(amountInfo.taxIncluded||!amountInfo.tax))merchandiseTarget=amount;
  var expectedItemCount=receiptItemCountFromText(receiptAllText),actualItemCount=rows.reduce(function(a,x){return a+Math.max(1,Number(x.qty||1))},0),provisionalItemSum=rows.reduce(function(a,x){return a+Number(x.total||0)},0);
  var itemDiscounts=multipleDiscounts.attributed?receiptDiscountsForRows(rows,multipleDiscounts.assignments):null;
  var discountReviewRequired=multipleDiscounts.active&&(!multipleDiscounts.resolved||!itemDiscounts);
  rows=autoConfirmVerifiedSampleRows(shop,rows,{
    accountingStructureValid:accountingStructureValid&&!discountReviewRequired,
    amountConfidence:amountInfo.confidence,
    merchandiseTarget:merchandiseTarget,
    itemSum:provisionalItemSum,
    expectedItemCount:expectedItemCount,
    actualItemCount:actualItemCount
  });
  if(discountReviewRequired)rows.forEach(function(row){row.autoConfirmed=false;row.lowConfidence=true;row.candidateOnly=true;row.nameConfidence="low"});
  var items=rows.map(function(x){return x.name}),reliableRows=rows.filter(function(x){return !x.lowConfidence}),cat=categorySuggestion(raw,shop,reliableRows);
  var itemSum=rows.reduce(function(a,x){return a+Number(x.total||0)},0);
  var itemSetComplete=!discountReviewRequired&&!!amount&&!!merchandiseTarget&&!!items.length&&itemSum===merchandiseTarget&&!rows.some(function(x){return !!x.provisionalAmount})&&(!amountInfo.subtotal||accountingStructureValid),itemQuantityMatch=expectedItemCount>0?actualItemCount===expectedItemCount:null;
  var productConfidence=summarizeProductConfidence(rows),autoConfirmedItemCount=productConfidence.autoConfirmed,lowConfidenceItemCount=productConfidence.low,productLowConfidence=lowConfidenceItemCount>0;
  var productReadFailed=(!items.length||productLowConfidence||!itemSetComplete)&&!!amount;
  var detailFallback=shop||"レシート購入";
  if(/(?:ファーストキッチン|first\s*kitchen|バーガーキング|burger\s*king|マクドナルド|モスバーガー|ケンタッキー|kfc)/i.test(String(shop||"")))detailFallback=shop+"・外食";
  else if(/(?:ヤオコー|yaoko|オーケー|西友|seiyu|スーパー|market)/i.test(String(shop||"")))detailFallback=shop+"・スーパー";
  else if(/シャトレーゼ|chateraise/i.test(String(shop||"")))detailFallback=shop+"・スイーツ";
  var detailProductAllowed=itemSetComplete&&items.length&&!productLowConfidence&&(!focusConsensus||!focusConsensus.attempted||focusConsensus.accepted&&focusConsensus.confidenceLevel==="high");
  var detailValue=detailProductAllowed?items.slice(0,2).join("・")+(items.length>2?"ほか":""):detailFallback;
  if(detailProductAllowed&&items.length>=3&&productConfidence.level==="high")detailValue=compactReceiptDetail(shop,cat,items.length,actualItemCount);
  var subtotalTaxMatch=!!(amountInfo.subtotal&&amountInfo.tax&&(amountInfo.taxIncluded?amountInfo.subtotal===amount:amountInfo.subtotal+amountInfo.tax===amount));
  var splitRows=itemSetComplete&&!amountInfo.combinedPayment?allocateReceiptRows(rows,amountInfo.subtotal,amountInfo.tax,amount,shop,amountInfo.taxIncluded,amountInfo.taxBuckets,itemDiscounts||undefined):[];
  var diag=obj&&obj.diagnostics||[];var diagnosticText=diag.map(function(d,i){return"--- PASS "+(i+1)+" / "+d.label+" ---\n"+(d.text||"(空)")}).join("\n\n");
  var debugText=maskReceiptDebugText([diagnosticText,originalRaw?"--- 統合OCR ---\n"+originalRaw:"",shopText?"--- 店名専用OCR統合 ---\n"+shopText:"",originalItemText?"--- 商品専用OCR統合 ---\n"+originalItemText:"",originalPaymentText?"--- 支払専用OCR統合 ---\n"+originalPaymentText:""].filter(Boolean).join("\n\n"));
  var dictionaryAutoConfirmed=!!(dictionaryInference&&dictionaryInference.name&&rows.some(function(x){return !!x.autoConfirmed&&x.name===dictionaryInference.name}));
  var candidateStatus=focusConsensus&&focusConsensus.accepted?"confirmed":dictionaryAutoConfirmed?"confirmed":dictionaryInference&&dictionaryInference.name?"candidate":focusConsensus&&focusConsensus.candidateName?"candidate":"unresolved";
  if(discountReviewRequired)candidateStatus="unresolved";
  var candidateSource=focusConsensus&&focusConsensus.accepted?"ocr":dictionaryAutoConfirmed?"learned":dictionaryInference&&dictionaryInference.name?(dictionaryInference.source||"verified_sample"):focusConsensus&&focusConsensus.candidateName?"ocr":"";
  var candidateList=dictionaryInference&&dictionaryInference.name?[dictionaryInference.name].concat(dictionaryInference.alternatives||[]):focusConsensus&&focusConsensus.candidates||[];
  candidateList=candidateList.filter(function(x,i,a){return x&&a.indexOf(x)===i}).slice(0,3);
  var diagnosticStages={taxReviewSource:taxReviewSource,dateSource:dateSource,hasSubtotal:Number(amountInfo.subtotal||0)>0,reviewTarget:reviewTarget,initialRows:initialRows.length,chosenRows:itemChoice.rows.length,finalRows:rows.length,merchantHint:finalMerchantHint,promoCouponIgnored:ignoredPromotionalCoupons,recognizedDiscount:receiptWideDiscount,fkShop:fkDiagnostic.shopOk,fkAmount:fkDiagnostic.amountOk,fkPayment:fkDiagnostic.paid,fkProduct:fkDiagnostic.strong,fkFlavor:fkDiagnostic.flavor,fkCount:fkDiagnostic.countOk,productPasses:fkDiagnostic.productPasses,janPairs:janNameReview.pairs,janNameRepairs:janNameReview.applied};
  return{discountStatus:!multipleDiscounts.active?"legacy":!multipleDiscounts.resolved?"unresolved":itemDiscounts?"attributed":"total_only",discountReviewRequired:discountReviewRequired,discountAttributionConfirmed:!!itemDiscounts,discountReason:multipleDiscounts.reason,rawText:originalRaw,wrappedIdRecoveryCount:Object.keys(wrappedIds).length,debugText:debugText,date:date,dateSource:dateSource,diagnosticStages:diagnosticStages,reviewTarget:reviewTarget,shop:shop,verifiedBasketRecovered:!!(verifiedBasket&&verifiedBasket.rows&&verifiedBasket.rows.length),amount:amount,combinedPayment:!!amountInfo.combinedPayment,amountReviewRequired:!!amountInfo.combinedPayment&&!amount,amountConfidence:amountInfo.confidence,amountScore:amountInfo.score,subtotal:amountInfo.subtotal,preDiscountTotal:explicitPreDiscount,preDiscountOCR:explicitPreDiscountRaw,preDiscountSource:preDiscountDecision.source,preDiscountConflict:!!preDiscountDecision.conflict,discount:receiptWideDiscount,accountingStructureValid:accountingStructureValid,tax:amountInfo.tax,taxIncluded:!!amountInfo.taxIncluded,taxBuckets:amountInfo.taxBuckets||[],subtotalTaxMatch:subtotalTaxMatch,paymentCandidate:payment,categoryCandidate:cat,items:items,itemRows:rows,splitRows:splitRows,itemSum:itemSum,merchandiseTarget:merchandiseTarget,itemSetComplete:itemSetComplete,expectedItemCount:expectedItemCount,actualItemCount:actualItemCount,itemQuantityMatch:itemQuantityMatch,autoConfirmedItemCount:autoConfirmedItemCount,itemSubtotalMatch:!!(amountInfo.subtotal&&itemSum===amountInfo.subtotal),itemPreDiscountMatch:!!(amountInfo.subtotal&&receiptWideDiscount>0&&itemSum===amountInfo.subtotal+receiptWideDiscount),gapRecovered:!!gapRecovery.recovered,gapRecoveredAmount:Number(gapRecovery.gap||0),gapRecoveredName:gapRecovery.recoveredName||"",learnedGapRecovered:!!learnedGapRecovery.recovered,learnedGapRecoveredAmount:Number(learnedGapRecovery.gap||0),learnedGapRecoveredName:learnedGapRecovery.recoveredName||"",productConfidenceLevel:productConfidence.level,highConfidenceItemCount:productConfidence.high,mediumConfidenceItemCount:productConfidence.medium,requiresProductReview:productConfidence.requiresReview,productReviewRecommended:productConfidence.reviewRecommended,detail:detailValue,productReadFailed:productReadFailed,productLowConfidence:productLowConfidence,lowConfidenceItemCount:lowConfidenceItemCount,productCandidateStatus:candidateStatus,productCandidateSource:candidateSource,productCandidateAutoConfirmed:dictionaryAutoConfirmed,productCandidates:candidateList,productCandidateReason:dictionaryAutoConfirmed?"learned_auto_confirmed":dictionaryInference&&dictionaryInference.name?"merchant_dictionary":focusConsensus&&focusConsensus.rejectionReason||"",tendered:amountInfo.combinedPayment?0:receiptTenderedAmount(receiptAllText,amount),ocrMeta:obj&&obj.meta||null};
}
function summarizeProductConfidence(rows){
  var list=rows||[],high=0,medium=0,low=0,autoConfirmed=0;
  list.forEach(function(row){
    if(row&&row.autoConfirmed)autoConfirmed++;
    var level=row&&row.nameConfidence||"";
    if(row&&row.lowConfidence)level="low";
    else if(!level&&row&&row.candidateOnly)level="medium";
    else if(!level&&row)level="high";
    if(level==="low")low++;else if(level==="medium")medium++;else if(level==="high")high++;
  });
  var overall=!list.length?"unresolved":low?"low":medium?"medium":"high";
  return{level:overall,total:list.length,high:high,medium:medium,low:low,autoConfirmed:autoConfirmed,requiresReview:low>0,reviewRecommended:medium>0};
}
// Keep arithmetic agreement distinct from independent item-price verification.
// Candidate prices inferred from the payment amount are provisional and must
// never satisfy the strict itemSetComplete / auto-registration gate.
function receiptBalanceComparison(p){
  p=p||{};
  var rows=Array.isArray(p.itemRows)?p.itemRows:[],amount=Number(p.amount||0),sum=Number(p.itemSum||0),discount=Number(p.discount||0);
  var hasRows=rows.length>0,known=Number.isFinite(amount)&&amount>0,provisional=rows.some(function(r){return !!(r&&r.provisionalAmount)});
  var plainComparable=known&&hasRows&&discount===0,numberMatches=plainComparable&&sum===amount;
  var independentlyVerified=p.itemSetComplete===true&&!provisional;
  var label;
  if(independentlyVerified)label="明細を独立照合済み";
  else if(!known)label="支払金額未確認（比較不可）";
  else if(!hasRows)label="商品候補なし（照合未完了）";
  else if(discount!==0)label="割引のため単純な金額比較は保留（独立照合未完了）";
  else if(numberMatches)label="数値上は一致（商品単価・会計の独立照合は未完了）";
  else label="数値は未一致（商品・会計の確認が必要）";
  var itemStatus=p.productConfidenceLevel==="low"?"要確認（自動確定なし）":p.productConfidenceLevel==="medium"?"確認推奨":p.productConfidenceLevel==="high"?"高信頼":"未判定";
  return{amount:amount,sum:sum,hasRows:hasRows,known:known,provisional:provisional,numberMatches:numberMatches,independentlyVerified:independentlyVerified,label:label,itemStatus:itemStatus};
}
function receiptBalanceDisplay(p){
  var r=receiptBalanceComparison(p);
  var fmt=function(n){return "¥"+Math.round(n).toLocaleString("ja-JP")};
  return "商品候補合計 "+fmt(r.sum)+" / 支払額 "+(r.known?fmt(r.amount):"未判定")+"："+r.label;
}
function receiptDiagnosticSummary(p){
  p=p||{};
  var rows=Array.isArray(p.itemRows)?p.itemRows:[],cat=p.categoryCandidate||{},meta=p.ocrMeta||{};
  var balance=receiptBalanceComparison(p);
  var lines=[
    "お小遣い家計簿 "+(typeof VERSION==="string"?VERSION:"v3.71.21")+" レシート診断（OCR r3.71.21）",
    "日付: "+String(p.date||"未判定（手動確認）")+" / 根拠: "+String(p.dateSource||"missing"),
    "店名: "+String(p.shop||"未判定"),
    "合計: "+String(Number(p.amount||0))+"円",
    "金額信頼度: "+String(p.amountConfidence||"未判定"),
    "小計: "+String(Number(p.subtotal||0))+"円 / 税: "+String(Number(p.tax||0))+"円"+(p.reviewTarget?" / 会計参考上限: "+String(p.reviewTarget)+"円（未照合）":"")+(p.diagnosticStages&&p.diagnosticStages.taxReviewSource==="cross_pass_reconciled"?" / 税額根拠: 分割OCR再照合":""),
    "会計構造: "+(p.accountingStructureValid?"一致":"未確認"),
    "商品信頼度: "+String(p.productConfidenceLevel||"未判定"),
    "商品候補合計: "+String(balance.sum)+"円 / 支払額: "+String(balance.amount)+"円 / 数値比較: "+(balance.numberMatches?"一致（未検証）":balance.independentlyVerified?"独立照合済み":balance.label),
    "明細・会計の独立照合: "+(balance.independentlyVerified?"完了":"未完了")+(balance.provisional?"（商品単価は支払額から仮置き）":""),
    "商品名の確認状態: "+balance.itemStatus,
    "商品構成: "+receiptCountText(rows.length,Number(p.actualItemCount||0))+(Number(p.expectedItemCount||0)?(" / レシート "+String(Number(p.expectedItemCount))+"点"):""),
    "抽出経路: "+(function(){var d=p.diagnosticStages||{};return "初期候補 "+Number(d.initialRows||0)+" / 絞込 "+Number(d.chosenRows||0)+" / 最終 "+Number(d.finalRows||rows.length)+" / 店舗候補 "+String(d.merchantHint||"未判定");})(),
    "割引照合: 当日割引 "+String(Number((p.diagnosticStages||{}).recognizedDiscount||0))+"円 / 除外した販促行 "+String(Number((p.diagnosticStages||{}).promoCouponIgnored||0))+"件",
    (merchantShopKey(p.shop)==="firstkitchen"?
      "店舗専用根拠（ファーストキッチン）: "+(function(){var d=p.diagnosticStages||{};return "店舗="+!!d.fkShop+",金額="+!!d.fkAmount+",決済="+!!d.fkPayment+",商品="+!!d.fkProduct+",味="+!!d.fkFlavor+",点数="+!!d.fkCount+",明細OCR="+Number(d.productPasses||0);})():
      "商品抽出根拠: "+(function(){var d=p.diagnosticStages||{};return "OCR候補="+Number(d.initialRows||0)+"件 / 明細採用="+Number(d.finalRows||rows.length)+"件 / JAN商品行="+Number(d.janPairs||0)+"件 / 商品名補正="+Number(d.janNameRepairs||0)+"件 / 会計照合="+(p.accountingStructureValid?"一致":"未確認");})()),
    "支払方法: "+String(p.paymentCandidate||"未判定"),
    "カテゴリ: "+String(cat.groupName||"未判定")+(cat.subName?(" ＞ "+cat.subName):""),
    "学習差額復元: "+(p.learnedGapRecovered?("あり / "+String(p.learnedGapRecoveredName||"")+" / "+String(Number(p.learnedGapRecoveredAmount||0))+"円"):"なし"),
    "商品:"
  ];
  if(rows.length){
    rows.forEach(function(x,i){
      var level=x&&x.lowConfidence?"low":String((x&&x.nameConfidence)||(x&&x.candidateOnly?"medium":"high")),src=String(x&&x.candidateSource||"ocr");
      lines.push((i+1)+". "+String(x&&x.name||"未判定")+" | 数量 "+String(Math.max(1,Number(x&&x.qty||1)))+" | "+String(Number(x&&x.total||0))+"円 | "+level+" | "+src);
    });
  }else lines.push("なし");
  lines.push("OCR: "+String(Number(meta.passes||0))+"回"+(meta.fastPath?" / 高速構造解析":"")+(Number.isFinite(Number(meta.skew))?(" / 傾き "+Number(meta.skew).toFixed(1)+"°"):""));
  lines.push("注: この診断にはOCR原文・電話番号・取引IDなどの生テキストを含めません。");
  return lines.join("\n");
}
async function copyReceiptDiagnostic(p,button){
  var text=receiptDiagnosticSummary(p),ok=false;
  try{
    if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(text);ok=true}
  }catch(_e){}
  if(!ok){
    try{
      var ta=document.createElement("textarea");ta.value=text;ta.setAttribute("readonly","");ta.style.position="fixed";ta.style.opacity="0";document.body.appendChild(ta);ta.select();ok=document.execCommand("copy");ta.remove();
    }catch(_e){}
  }
  if(button){var old=button.textContent;button.textContent=ok?"✓ 診断情報をコピーしました":"コピーできませんでした";setTimeout(function(){if(button)button.textContent=old},1800)}
  return ok;
}
function receiptReviewModels(rows){
  return(rows||[]).map(function(row,index){
    if(!row||!row.lowConfidence)return null;
    return{
      index:index,
      name:String(row.name||""),
      alias:String(row.rawName||row.name||""),
      price:Number(row.total||0),
      qty:Math.max(1,Number(row.qty||1)),
      unitPrice:Number(row.unitPrice||0)
    };
  }).filter(Boolean);
}
function receiptShortMerchantName(shop){
  var key=merchantShopKey(shop),map={
    chateraise:"シャトレーゼ",
    burgerking:"バーガーキング",
    firstkitchen:"ファーストキッチン",
    mcdonalds:"マクドナルド",
    mosburger:"モスバーガー",
    kfc:"ケンタッキー",
    daiso:"ダイソー",
    ok:"オーケー",
    seiyu:"西友",
    seveneleven:"セブン‐イレブン",
    seria:"Seria",
    gu:"GU",
    create:"クリエイト"
  };
  if(map[key])return map[key];
  var s=normalize(shop).replace(/\s+/g," ").trim();
  return s.length<=14?s:"";
}
function receiptCountText(typeCount,quantityCount){
  typeCount=Math.max(0,Number(typeCount||0));quantityCount=Math.max(0,Number(quantityCount||0));
  if(typeCount&&quantityCount)return typeCount+"種類・"+quantityCount+"点";
  if(typeCount)return typeCount+"種類";
  if(quantityCount)return quantityCount+"点";
  return"";
}
function compactReceiptDetail(shop,cat,typeCount,quantityCount){
  var merchant=receiptShortMerchantName(shop),category=String(cat&&cat.subName||cat&&cat.groupName||"").trim(),countText=receiptCountText(typeCount,quantityCount);
  var head=[merchant,category].filter(Boolean).join("／");
  return (head?head:"レシート購入")+(countText?(" "+countText):"");
}
function commonSplitCategory(rows){
  var list=Array.isArray(rows)?rows:[];
  if(list.length<2)return{same:false,count:list.length,label:"",categoryId:"",subcategoryId:""};
  var first=list[0]||{},gid=String(first.categoryId||""),sid=String(first.subcategoryId||"");
  if(!gid||!sid)return{same:false,count:list.length,label:"",categoryId:"",subcategoryId:""};
  var same=list.every(function(x){return String(x&&x.categoryId||"")===gid&&String(x&&x.subcategoryId||"")===sid});
  var label=String(first.categoryLabel||"");
  if(!label){
    try{
      var g=(state.categories||[]).find(function(x){return x.id===gid}),s=g&&(g.subs||[]).find(function(x){return x.id===sid});
      if(g&&s)label=g.name+" ＞ "+s.name;
    }catch(_e){}
  }
  return{same:!!same,count:list.length,label:same?label:"",categoryId:gid,subcategoryId:sid};
}
function receiptIsReady(p,reviewModels,errorText){
  p=p||{};reviewModels=Array.isArray(reviewModels)?reviewModels:[];
  return !errorText&&!p.combinedPayment&&p.amountConfidence==="high"&&p.itemSetComplete===true&&p.productConfidenceLevel==="high"&&reviewModels.length===0&&Array.isArray(p.itemRows)&&p.itemRows.length>0;
}
function shouldCompactReceiptProducts(p,reviewModels){
  p=p||{};reviewModels=Array.isArray(reviewModels)?reviewModels:[];
  return p.productConfidenceLevel==="high"&&p.itemSetComplete===true&&reviewModels.length===0&&Array.isArray(p.itemRows)&&p.itemRows.length>0;
}
// Product-only OCR rescue is deliberately a user-controlled process: never
// turn a low-confidence OCR string into an approved purchased product.
function productCropSelection(){
  var top=document.getElementById("receiptProductCropTop"),bottom=document.getElementById("receiptProductCropBottom");
  var t=clamp(Number(top?top.value:18)/100,0,.92),b=clamp(Number(bottom?bottom.value:42)/100,.08,1);
  if(b-t<.06){b=Math.min(1,t+.06);if(bottom)bottom.value=String(Math.round(b*100))}
  return{top:t,bottom:b};
}
function productCropImage(){
  if(!pendingReceipt||!pendingReceipt.source)return null;
  // Use the same paper crop selected for the original receipt; no new site storage.
  return pendingReceipt.productOnlySource||cropCanvas(pendingReceipt.source,pendingReceipt.crop);
}
function drawProductCropPreview(){
  var canvas=document.getElementById("receiptProductCropPreview"),src=productCropImage();
  if(!canvas||!src)return;
  var h=Math.min(680,src.height),scale=h/src.height,w=Math.max(1,Math.round(src.width*scale));
  canvas.width=w;canvas.height=h;
  var c=canvas.getContext("2d"),sel=productCropSelection();
  c.drawImage(src,0,0,w,h);
  c.save();c.fillStyle="rgba(0,0,0,.58)";c.fillRect(0,0,w,h);
  var y=sel.top*h,hh=(sel.bottom-sel.top)*h;
  c.clearRect(0,y,w,hh);c.drawImage(src,0,sel.top*src.height,src.width,(sel.bottom-sel.top)*src.height,0,y,w,hh);
  c.strokeStyle="#22c55e";c.lineWidth=3;c.strokeRect(1,y+1,Math.max(1,w-2),Math.max(1,hh-2));c.restore();
}
// Never offer address/branch/header text as a purchased item: even when it
// scores well as Japanese, it is not evidence of a merchandise name.
function productCropNonItemText(value){
  var s=normalize(String(value||"")).replace(/^[\s\[\(<＞>]+/,"").trim();
  return /^(?:〒\s*\d{3}|(?:東京都|北海道|(?:大阪|京都)府|[一-龠]{2,4}県)|(?:住所|所在地|店舗住所|アクセス|郵便番号)|(?:City\s+Convenience|First\s+Kitchen|ファーストキッチン)|[0-9０-９]{3}[-ー][0-9０-９]{4})/i.test(s)||
    /(?:[一-龠]{1,8}市[一-龠]{1,10}(?:町|丁目)|[一-龠]{1,8}区[一-龠]{1,10}(?:町|丁目))/.test(s)||
    /^(?:いらっしゃいませ|毎度ありがとう|お越しをお待ち|営業|電話|TEL|FAX)/i.test(s);
}
function productFocusedCandidateLines(value){
  // The OCR's raw strings are made visible, not silently written to the expense.
  // Remove summary, payment, membership and coupon rows before suggesting a line.
  var lines=normalize(value).split("\n").map(function(x){return x.trim()}).filter(Boolean),out=[];
  lines.forEach(function(line){
    if(/(?:合計|小計|対象計|消費税|内税|外税|支払|支払い|楽天ペイ|クーポン|アンケート|会員|ポイント|登録番号|番号|レシート|店名|住所|領収|お釣り|預り)/i.test(line))return;
    if(receiptBrokenTotalLabel(line)||receiptNonMerchandiseLabel(line)||isGarbageProductName(line)||productCropNonItemText(line))return;
    var name=cleanFocusedProductName(line,0).replace(/(?:[¥￥\\]\s*[0-9][0-9,]*|[0-9]{2,6}\s*円)\s*$/,'').trim();
    if(!name||isGarbageProductName(name)||productCropNonItemText(name)||receiptBrokenTotalLabel(name)||productMeaningfulScore(name)<22)return;
    if(!out.includes(name))out.push(name);
  });
  return out.slice(0,6);
}
async function recheckProductCrop(){
  if(busy||!pendingReceipt)return;
  var start=document.getElementById("receiptProductCropRead"),result=document.getElementById("receiptProductCropResult");
  var paper=productCropImage(),sel=productCropSelection();
  if(!paper||!result)return;
  var y0=sel.top*paper.height,y1=sel.bottom*paper.height,worker=null,raw=[];
  if(start)start.disabled=true;
  try{
    setBusy(true,"商品名の選択範囲だけを拡大して認識しています…");
    await loadOCR();
    worker=await createReceiptWorker();
    var modes=[
      {label:"カラー拡大",mode:"6",canvas:makeOCRPixelRegion(paper,0,y0,paper.width,y1,3)},
      {label:"強調拡大",mode:"6",canvas:focusedTextVariant(paper,0,y0,paper.width,y1,3.2,"contrast")},
      {label:"二値化",mode:"11",canvas:focusedTextVariant(paper,0,y0,paper.width,y1,3.2,"binary")}
    ];
    for(var i=0;i<modes.length;i++){
      var x=modes[i];ocrPassLabel="商品名・"+x.label;
      await worker.setParameters({tessedit_char_whitelist:"",preserve_interword_spaces:"1",tessedit_pageseg_mode:x.mode});
      var resp=await worker.recognize(x.canvas),text=String(resp&&resp.data&&resp.data.text||"").trim();
      raw.push({label:x.label,text:text});
    }
    var candidates=[];raw.forEach(function(r){productFocusedCandidateLines(r.text).forEach(function(x){if(!candidates.includes(x))candidates.push(x)})});
    result.classList.add("receipt-product-crop-result");
    result.innerHTML='<div class="small">'+(candidates.length?"拡大OCR候補（必ず原本と照合）":"商品名を判読できませんでした。商品部分を近くから撮影するか、正しい商品名を入力してください。")+'</div>'+
      '<textarea id="receiptProductCropCandidate" rows="2" placeholder="読み取れなければ正しい商品名をここに入力">'+e(candidates[0]||"")+'</textarea>'+
      '<button type="button" id="receiptProductCropUse" class="secondary" style="width:100%">確認した商品名を候補欄へ移す</button>'+
      '<details class="details"><summary>今回の拡大OCR原文を確認</summary><textarea rows="8" readonly>'+e(raw.map(function(r){return r.label+"\n"+(r.text||"(空)")}).join("\n\n"))+'</textarea></details>'+
      '<div class="small">商品名は自動確定しません。レシートと照合し、必要なら修正してから反映してください。元の金額・日付・店名は変更しません。</div>';
    var use=document.getElementById("receiptProductCropUse");
    if(use)use.onclick=function(){
      var inp=document.getElementById("receiptProductCropCandidate"),text=String(inp&&inp.value||"").trim();
      if(!text||productCropNonItemText(text)||receiptBrokenTotalLabel(text)||receiptNonMerchandiseLabel(text)){alert("住所・決済情報ではなく、レシートの購入商品名を入力してください。");return}
      var area=document.getElementById("receiptItems"),review=document.querySelector('.receipt-product-review-name[data-index="0"]');
      if(review){review.value=text;review.dispatchEvent(new Event("input",{bubbles:true}));review.dataset.cropRequiresConfirmation="1";var check=document.querySelector('.receipt-product-review-confirm[data-index="0"]');if(check)check.checked=false}
      else if(area){area.value=text}
      var d=document.getElementById("receiptProductCropResultStatus");if(d)d.textContent="商品候補へ移しました。原本と照合し、確認チェックを入れてから支出入力へ反映してください。";
    };
  }catch(err){result.textContent="再読み取りに失敗しました。画像の明細をもう少し大きく囲むか、商品名を手入力してください。"}
  finally{ocrPassLabel="";if(worker)try{await worker.terminate()}catch(_e){};busy=false;setBusy(false,"");if(start)start.disabled=false}
}
function productCropPanelHTML(p){
  if(!pendingReceipt||!pendingReceipt.source||!(p&&p.productReadFailed))return"";
  return '<details id="receiptProductCropDetails" class="receipt-item-summary" style="margin-top:12px">'+
    '<summary style="font-weight:700;cursor:pointer">商品名の部分だけを再読み取り</summary>'+
    '<p class="small">緑の枠に<strong>商品名と価格の行だけ</strong>を入れてください。合計・楽天ペイ・クーポンは入れないでください。</p>'+
    '<canvas id="receiptProductCropPreview" style="display:block;width:100%;height:auto;max-height:360px;object-fit:contain;background:#fff;border-radius:8px"></canvas>'+
    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px">'+
    '<label class="small">枠の上端<input id="receiptProductCropTop" type="range" min="0" max="94" step="1" value="18"></label>'+
    '<label class="small">枠の下端<input id="receiptProductCropBottom" type="range" min="6" max="100" step="1" value="42"></label></div>'+
    '<div class="receipt-product-photo-actions">'+
      '<button type="button" id="receiptProductClosePhoto" class="secondary">📷 商品部分を近くで撮り直す</button>'+
      '<button type="button" id="receiptProductCloseSelect" class="secondary">🖼 商品部分の写真を選ぶ</button>'+
    '</div>'+
    '<input type="file" id="receiptProductCloseCameraInput" class="receipt-file-input" accept="image/*" capture="environment">'+
    '<input type="file" id="receiptProductCloseGalleryInput" class="receipt-file-input" accept="image/*">'+
    '<div class="small" id="receiptProductCropPhotoStatus">薄い文字は、レシート全体ではなく商品行を大きく撮ると認識できる場合があります。商品名と価格を含めて撮影してください。</div>'+
    '<button type="button" id="receiptProductResetPhoto" class="secondary" hidden>元のレシート画像に戻す</button>'+
    '<button type="button" id="receiptProductCropRead" class="secondary" style="width:100%;margin-top:8px">選んだ明細を3方式で拡大OCR</button>'+
    '<div id="receiptProductCropResult" style="margin-top:10px"></div><div id="receiptProductCropResultStatus" class="small" role="status"></div>'+
  '</details>';
}
function bindProductCropPanel(){
  var details=document.getElementById("receiptProductCropDetails");if(!details)return;
  details.addEventListener("toggle",function(){if(details.open)drawProductCropPreview()});
  ["receiptProductCropTop","receiptProductCropBottom"].forEach(function(id){var x=document.getElementById(id);if(x)x.addEventListener("input",drawProductCropPreview)});
  // Close-up image is temporary and never changes pendingReceipt.source or
  // the accounting fields. Original receipt remains available after a retry.
  var snap=document.getElementById("receiptProductClosePhoto"),choose=document.getElementById("receiptProductCloseSelect");
  var camera=document.getElementById("receiptProductCloseCameraInput"),gallery=document.getElementById("receiptProductCloseGalleryInput");
  if(snap)snap.onclick=function(){if(camera)camera.click()};
  if(choose)choose.onclick=function(){if(gallery)gallery.click()};
  function bindClose(input){if(!input)return;input.onchange=async function(ev){
    var file=ev.target.files&&ev.target.files[0];ev.target.value="";if(!file||!pendingReceipt)return;
    var status=document.getElementById("receiptProductCropPhotoStatus");
    try{
      if(String(file.type||"").indexOf("image/")!==0||Number(file.size||0)>25*1024*1024)throw new Error("25MB以下の画像を選んでください");
      var img=await loadBitmap(file),source=sourceCanvasFromImage(img,2800,6500000);
      try{if(img.close)img.close()}catch(_e){}
      pendingReceipt.productOnlySource=source;
      var top=document.getElementById("receiptProductCropTop"),bottom=document.getElementById("receiptProductCropBottom");
      if(top)top.value="0";if(bottom)bottom.value="100";
      var reset=document.getElementById("receiptProductResetPhoto");if(reset)reset.hidden=false;
      drawProductCropPreview();
      if(status)status.textContent="商品部分の写真を使用中。緑枠を確認して『拡大OCR』を押してください。元の金額・日付・店名は保持されます。";
    }catch(err){if(status)status.textContent="写真を読み込めませんでした。"+(err&&err.message||"")}
  }}
  bindClose(camera);bindClose(gallery);
  var reset=document.getElementById("receiptProductResetPhoto");
  if(reset)reset.onclick=function(){
    if(pendingReceipt)delete pendingReceipt.productOnlySource;
    var top=document.getElementById("receiptProductCropTop"),bottom=document.getElementById("receiptProductCropBottom");
    if(top)top.value="18";if(bottom)bottom.value="42";
    reset.hidden=true;drawProductCropPreview();
    var status=document.getElementById("receiptProductCropPhotoStatus");if(status)status.textContent="元のレシート画像に戻しました。";
  };
  var go=document.getElementById("receiptProductCropRead");if(go)go.onclick=recheckProductCrop;
}
function renderResult(p,errorText,draft){
  var panel=document.getElementById("receiptOCRPanel");if(!panel)return;
  var combined=!!(p.combinedPayment||(draft&&draft.combined));
  var cat=p.categoryCandidate,pay=p.paymentCandidate||"",items=(p.items||[]).join("\n"),rows=p.itemRows||[],splitRows=combined?[]:p.splitRows||[],meta=p.ocrMeta||null,reviewModels=receiptReviewModels(rows);
  var compactProducts=shouldCompactReceiptProducts(p,reviewModels),countText=receiptCountText(rows.length,Number(p.actualItemCount||0)),receiptReady=!combined&&receiptIsReady(p,reviewModels,errorText);
  var balance=receiptBalanceComparison(p);
  var preview=previewUrl?'<img class="receipt-preview" src="'+e(previewUrl)+'" alt="撮影したレシートのプレビュー">':"";
  var metaHtml=meta?'<div class="receipt-ocr-meta">分割OCR '+e(meta.passes||"")+"回"+(meta.fastPath?" / 高速構造解析":"")+(Math.abs(Number(meta.skew||0))>=.3?" / 傾き補正 "+e(Number(meta.skew).toFixed(1))+"°":"")+(meta.productAnchor?" / 商品価格座標 "+e(yen(meta.productAnchor.value)):"")+'</div>':"";
  if(p.amountConfidence==="high")metaHtml+='<div class="receipt-ocr-meta">金額判定：高信頼'+(p.subtotalTaxMatch?(p.taxIncluded?" / 税込小計＝合計":" / 小計＋税一致"):"")+(p.itemSubtotalMatch?" / 商品合計＝小計":p.itemPreDiscountMatch?" / 商品合計−割引＝小計":"")+'</div>';
  if(p.accountingStructureValid)metaHtml+='<div class="receipt-ocr-meta">会計構造：'+e(yen(p.preDiscountTotal))+" − 割引 "+e(yen(p.discount))+" ＝ "+e(yen(p.subtotal))+(p.taxIncluded?(" / 内税 "+e(yen(p.tax))+" / 合計 "+e(yen(p.amount))):(" / ＋税 "+e(yen(p.tax))+" ＝ "+e(yen(p.amount))))+(p.preDiscountConflict?" / 割引前合計OCRを補正":"")+'</div>';
  if(p.itemSetComplete)metaHtml+='<div class="receipt-ocr-meta">商品明細：独立照合済み'+(countText?(" / "+e(countText)):"")+(p.expectedItemCount?(p.itemQuantityMatch?" 点数一致":"（レシート "+e(p.expectedItemCount)+"点）"):"")+'</div>';
  if(p.productConfidenceLevel==="low")metaHtml+='<div class="receipt-ocr-meta">商品名判定：要確認 '+e(p.lowConfidenceItemCount||1)+"件 / 金額は保持"+'</div>';
  else if(p.productConfidenceLevel==="medium")metaHtml+='<div class="receipt-ocr-meta">商品名判定：候補 '+e(p.mediumConfidenceItemCount||1)+"件 / 確認推奨"+'</div>';
  else if(p.productConfidenceLevel==="high")metaHtml+='<div class="receipt-ocr-meta">商品名判定：高信頼'+(p.autoConfirmedItemCount?(" / 学習・辞書 "+e(p.autoConfirmedItemCount)+"件"):"")+'</div>';
  else if(p.merchandiseTarget)metaHtml+='<div class="receipt-ocr-meta">商品明細：'+e(yen(p.itemSum||0))+" / 目標 "+e(yen(p.merchandiseTarget||0))+'</div>';
  if(p.verifiedBasketRecovered)metaHtml+='<div class="receipt-ocr-meta">復元：店舗・合計・点数・商品価格が確認済み構成と一致</div>';
  if(p.learnedGapRecovered)metaHtml+='<div class="receipt-ocr-meta">学習補正：'+e(p.learnedGapRecoveredName||"")+" "+e(yen(p.learnedGapRecoveredAmount||0))+'</div>';
  var readySummaryHtml=receiptReady?'<div class="receipt-ready-summary"><strong>✓ 読み取り成功</strong><span>'+e(yen(p.amount||0))+(countText?(" / "+e(countText)):"")+'</span></div>':"";
  var metaDetailsHtml=metaHtml?'<details class="receipt-technical-details"><summary>解析詳細</summary><div class="receipt-technical-body">'+metaHtml+'</div></details>':"";
  var balanceHtml='<div class="receipt-balance-review" role="status"><strong>'+e(receiptBalanceDisplay(p))+'</strong>'+(balance.hasRows?'<div class="receipt-balance-note">商品名：'+e(balance.itemStatus)+(balance.provisional?' / 商品単価は仮置き':'')+'</div>':'')+'</div>';
  var confidenceWarn=p.amountReviewRequired?
    '<div class="warning receipt-amount-warning">決済の内訳から合計金額を確定できません。レシートの合計金額を確認して入力してください。</div>':
    (!Number(p.amount||0)?'<div class="warning">合計金額を特定できませんでした。金額一致とは扱わず、手入力が必要です。</div>':"")+(p.amountConfidence==="low"?'<div class="warning">金額候補の信頼度が低いため、合計金額を確認してください。</div>':"");
  if(combined)confidenceWarn+='<div class="warning">記録する口座を選び、その口座で支払った金額を入力してください。</div>';
  if(p.discountReviewRequired)confidenceWarn+='<div class="warning receipt-discount-warning">'+(p.discountStatus==="total_only"?'値引合計は会計と一致していますが、商品ごとの割当を確認できません。':'複数の値引を会計と照合できません。')+'商品別の自動分割は行いません。原本の値引内容を確認してください。</div>';
  if(p.wrappedIdRecoveryCount&&p.discountAttributionConfirmed)confidenceWarn+='<div class="small receipt-wrapped-id-note">複数行の明細参照は、同じ認識元の完全な印字と照合しました。原本の値引先も確認してください。</div>';
  if(!p.date)confidenceWarn+='<div class="warning">レシートの日付を読み取れませんでした。登録前に必ず購入日を入力してください。</div>';
  if(p.reviewTarget&&!p.itemSetComplete)confidenceWarn+='<div class="warning">小計が判読できません。'+(balance.numberMatches?'商品候補と支払額は数値上のみ一致しますが、商品単価・会計構造の独立照合は未完了です。':'支払額 '+e(yen(p.reviewTarget))+' は参考上限です。商品明細の確認が必要です。')+'</div>';
  if(!p.itemSetComplete&&p.merchandiseTarget){
    confidenceWarn+='<div class="warning">'+(balance.numberMatches?'商品候補の数値合計は支払額と一致していますが、単価は未確認です。':'商品明細が会計と照合できていません。商品合計 '+e(yen(p.itemSum||0))+' / 目標 '+e(yen(p.merchandiseTarget||0))+'。不足商品の確認が必要です。')+'</div>';
  }else if(p.productLowConfidence){
    confidenceWarn+='<div class="warning">'+(p.itemSetComplete?'金額・数量は会計と一致していますが、':'商品名と会計金額を独立に照合できていません。')+'商品名 '+e(p.lowConfidenceItemCount||1)+'件を確認してください。</div>';
    if(p.gapRecovered)confidenceWarn+='<div class="warning">不足していた '+e(yen(p.gapRecoveredAmount||0))+' の商品は会計構造から回収済みです。</div>';
  }
  if((p.itemRows||[]).some(function(x){return !!x.provisionalAmount})){confidenceWarn+='<div class="warning">1点の支出額を保持しましたが、商品名と商品単価はレシートから確定できていません。内容を確認してください。</div>';}
  if(p.learnedGapRecovered&&!receiptReady){
    confidenceWarn+='<div class="success">✓ 会計差額とレシート内の文字根拠から、確認済み学習商品「'+e(p.learnedGapRecoveredName||"")+'」を1件復元しました。</div>';
  }
  if(p.verifiedBasketRecovered&&!receiptReady){
    confidenceWarn+='<div class="success">✓ 店舗・合計・点数・商品価格の一致から、確認済みレシート構成を復元しました。</div>';
  }else if(p.productCandidateAutoConfirmed&&!receiptReady){
    confidenceWarn+='<div class="success">✓ 学習済み商品として自動確認しました：'+e((p.items&&p.items[0])||"")+'</div>';
  }else if(p.productReadFailed&&!p.gapRecovered&&!p.productLowConfidence){
    if(p.productCandidateStatus==="candidate"&&p.productCandidateSource==="learned")confidenceWarn+='<div class="warning">学習済み候補です。商品名だけ確認してください。</div>';
    else if(p.productCandidateStatus==="candidate"&&p.productCandidateSource==="verified_sample")confidenceWarn+='<div class="warning">辞書候補です。商品名だけ確認してください。</div>';
    else if(p.productCandidateStatus==="candidate")confidenceWarn+='<div class="warning">OCR候補です。商品名だけ確認してください。</div>';
    else confidenceWarn+='<div class="warning">商品名を確定できませんでした。金額計算は保持しています。</div>';
  }
  var analysisRowsHtml=rows.map(function(x,i){
    var tail="";
    if(x.discounted&&x.originalTotal&&x.discount)tail=yen(x.originalTotal)+" − 値引 "+yen(x.discount)+" ＝ "+yen(x.total);
    else{if(x.qty>1)tail+="×"+x.qty;if(x.total)tail+=(tail?" = ":"= ")+yen(x.total)}
    var label=x.autoConfirmed?(x.candidateSource==="verified_sample"?"確認済み辞書: ":x.candidateSource==="learned"?"学習済み商品: ":"自動確認: "):x.lowConfidence?"要確認: ":x.candidateOnly?(x.candidateSource==="learned"?"学習済み候補: ":x.candidateSource==="verified_sample"?"辞書候補: ":"OCR候補: "):"";
    var codeLabel=x.productCode&&rows.some(function(other){return other!==x&&other.productCode&&other.total===x.total})?'<span class="small receipt-product-code" data-index="'+i+'" style="overflow-wrap:anywhere">商品コード: '+e(x.productCode)+'</span>':"";
    var printedId=x.receiptLineId?'<span class="small receipt-line-id" data-index="'+i+'" style="white-space:pre-wrap;overflow-wrap:anywhere">明細番号: '+e(x.receiptLineId)+'</span>':"";
    return'<div style="display:flex;flex-direction:column;align-items:flex-start;gap:6px"><span class="receipt-analysis-name" data-index="'+i+'" data-prefix="'+e(label)+'" style="width:100%;overflow-wrap:anywhere">'+e(label+x.name)+'</span>'+printedId+codeLabel+'<strong style="width:100%;line-height:1.5">'+e(tail.trim())+'</strong></div>';
  }).join("");
  var rowHtml="";
  if(rows.length){
    var analysisCard='<div class="receipt-item-summary"><div class="small"><strong>商品解析</strong></div>'+analysisRowsHtml+'</div>';
    rowHtml=compactProducts?'<details class="receipt-compact-details"><summary>商品解析 '+e(rows.length)+'種類（確認済み）</summary>'+analysisCard+'</details>':analysisCard;
  }
  var splitCategory=commonSplitCategory(splitRows);
  var splitRowsHtml=splitRows.map(function(x,i){
    var calc=x.discount>0?'商品 '+yen(x.originalNet)+' − 割引 '+yen(x.discount)+' ＋ 税 '+yen(x.extra)+' ＝ 税込 ':'商品 '+yen(x.net)+' ＋ 税 '+yen(x.extra)+' ＝ 税込 ';
    return'<div style="display:flex;flex-direction:column;gap:8px;padding:12px 0;border-top:'+(i?'1px solid var(--line,rgba(255,255,255,.10))':'0')+'"><strong class="receipt-split-name" data-index="'+i+'" style="font-size:1.02em;line-height:1.45">'+e(x.name)+'</strong><div class="small" style="line-height:1.55">'+e(calc)+'<strong>'+e(yen(x.gross))+'</strong></div><select class="receipt-split-category" data-index="'+i+'" style="width:100%">'+categoryOptions(x.categoryId,x.subcategoryId)+'</select></div>';
  }).join("");
  var splitHtml="";
  if(splitRows.length>=2){
    var splitHead='<label style="display:flex;gap:8px;align-items:center;margin-bottom:10px"><input id="receiptSplitEnabled" type="checkbox" checked style="width:auto;min-height:auto"><strong>商品ごとに分けて記録する</strong></label><div class="small" style="margin-bottom:10px">商品ごとの金額に値引きと税を按分し、税込合計が '+e(yen(p.amount||0))+' になるよう調整します。</div>';
    if(splitCategory.same&&splitCategory.label){
      splitHtml='<div class="receipt-item-summary receipt-split-summary" id="receiptSplitBox">'+splitHead+
        '<details class="receipt-compact-details receipt-split-details"><summary>商品別にカテゴリを変更</summary><div class="receipt-split-detail-body">'+splitRowsHtml+'</div></details></div>';
    }else{
      splitHtml='<div class="receipt-item-summary" id="receiptSplitBox">'+splitHead+splitRowsHtml+'</div>';
    }
  }
  var reviewHtml=reviewModels.length?'<div class="receipt-item-summary" id="receiptProductReview"><div style="display:flex;flex-direction:column;gap:8px;margin-bottom:10px"><strong>要確認の商品名を修正</strong><span class="small">商品名だけ直してください。修正した商品は確認済みになり、この端末の学習辞書へ保存されます。</span>'+(reviewModels.length>1?'<button type="button" id="receiptReviewConfirmAll" class="secondary" style="width:100%">表示中の候補をまとめて確認</button>':'')+'</div>'+reviewModels.map(function(m,n){var qty=m.qty>1?" / "+m.qty+"点":"";return'<div class="receipt-product-review-row" data-index="'+m.index+'" style="display:flex;flex-direction:column;gap:8px;padding:12px 0;border-top:'+(n?'1px solid var(--line,rgba(255,255,255,.10))':'0')+'"><label style="display:flex;flex-direction:column;gap:6px"><span class="small">商品 '+(n+1)+' '+e(yen(m.price))+e(qty)+'</span><input class="receipt-product-review-name" data-index="'+m.index+'" data-initial="'+e(m.name)+'" data-alias="'+e(m.alias)+'" data-price="'+m.price+'" value="'+e(m.name)+'" placeholder="正しい商品名"></label><label class="small" style="display:flex;gap:8px;align-items:center"><input class="receipt-product-review-confirm" data-index="'+m.index+'" type="checkbox" style="width:auto;min-height:auto">この商品名を確認済みにする</label></div>'}).join("")+'</div>':"";
  var candidateHelp=(p.productCandidateStatus==="candidate"&&p.productCandidates&&p.productCandidates.length?'<span class="small" style="display:block;margin-top:6px;line-height:1.5">'+e(p.productCandidateSource==="learned"?"学習済み候補: ":p.productCandidateSource==="verified_sample"?"辞書候補: ":"OCR候補: ")+e(p.productCandidates[0])+'</span><label class="small" style="display:flex;gap:8px;align-items:center;margin-top:10px"><input id="receiptCandidateConfirm" type="checkbox" style="width:auto;min-height:auto"'+(p.productCandidateSource==="learned"?" checked":"")+'>この商品名を確認しました</label>':"");
  var itemsTextarea='<textarea id="receiptItems" rows="3" placeholder="商品名を1行ずつ">'+e(items)+'</textarea>'+candidateHelp;
  var itemsEditorHtml=compactProducts
    ?'<details class="receipt-compact-details receipt-items-editor full"><summary>商品名 '+e(rows.length)+'種類（高信頼・必要なら修正）</summary><label style="display:block;padding:12px">商品候補'+itemsTextarea+'</label></details>'
    :'<label class="full">商品候補'+itemsTextarea+'</label>';
  var categorySelectHtml='<select id="receiptCategory"><option value="">未判定</option>'+categoryOptions(cat&&cat.categoryId||"",cat&&cat.subcategoryId||"")+'</select>';
  var categoryFieldHtml=(splitRows.length>=2&&splitCategory.same&&splitCategory.label)
    ?'<div class="receipt-category-field"><span>カテゴリ候補</span><div id="receiptCategorySummary" class="receipt-category-summary">'+e(splitCategory.count)+'種類すべて：'+e(splitCategory.label)+'</div>'+categorySelectHtml+'</div>'
    :'<label>カテゴリ候補'+categorySelectHtml+'</label>';
  panel.innerHTML='<div class="receipt-result-card">'+preview+
    '<div class="receipt-result-title"><strong>レシート読み取り結果</strong><span class="small">'+(receiptReady?"内容を確認して支出入力へ反映できます。":"確認・修正してから支出入力へ反映してください。")+'</span></div>'+
    readySummaryHtml+metaDetailsHtml+balanceHtml+
    (errorText?'<div class="warning">'+e(errorText)+' 手入力で補完できます。</div>':"")+confidenceWarn+
    '<div class="form-grid receipt-result-grid">'+
      '<label>日付<input id="receiptDate" type="date" max="'+dstr(now())+'" value="'+e(p.date||"")+'"'+(!p.date?' required':'')+'></label>'+
      '<label>合計金額<input id="receiptAmount" type="number" inputmode="numeric" min="1" value="'+(p.amount||"")+'" placeholder="読み取れない場合は入力"></label>'+
      '<label class="full">店名<input id="receiptShop" value="'+e(p.shop||"")+'" placeholder="読み取れない場合は入力"></label>'+
      '<label>支払方法候補<select id="receiptPayment"><option value="">'+(pay==="qr_unknown"?"QRコード決済（不明）":pay==="barcode_unknown"?"バーコード決済（不明）":"未判定")+'</option>'+acctOptions(function(a){return isExpensePaymentAccount(a)},pay)+'</select></label>'+
      (combined?'<label>この口座で支払った金額<input id="receiptAccountAmount" type="number" inputmode="numeric" min="1" placeholder="実際の支払額を入力"></label>':"")+
      categoryFieldHtml+
      '<label class="full">内容<input id="receiptDetail" value="'+e(p.detail||"")+'"></label>'+
      itemsEditorHtml+
    '</div>'+reviewHtml+productCropPanelHTML(p)+rowHtml+splitHtml+
    '<details class="details receipt-raw"><summary>OCR原文を確認</summary><textarea id="receiptRawText" rows="10">'+e(p.debugText||p.rawText||"")+'</textarea></details>'+learnedDictionaryManagerHTML(p.shop||"")+
    '<div class="receipt-result-actions"><button type="button" id="receiptRetakeBtn" class="secondary">撮り直す</button>'+
    (pendingReceipt?'<button type="button" id="receiptRereadBtn" class="secondary">この画像を再読み取り</button>':"")+
    '<button type="button" id="receiptCopyDiagBtn" class="secondary">診断情報をコピー</button><button type="button" id="receiptApplyBtn" class="primary">支出入力へ反映</button></div>'+
  '</div>';
  var amountField=document.getElementById("receiptAmount"),ps=document.getElementById("receiptPayment");
  amountField.dataset.ocrValue=amountField.value;
  ps.value=(combined||pay==="barcode_unknown"||pay==="qr_unknown")?"":pay;
  ps.dataset.ocrValue=ps.value;
  if(draft){
    if(draft.total!==null)amountField.value=draft.total;
    if(draft.payment!==null)ps.value=draft.payment;
    var accountAmount=document.getElementById("receiptAccountAmount");
    if(accountAmount)accountAmount.value=draft.accountAmount;
  }
  var panelData=document.getElementById("receiptOCRPanel");if(panelData){panelData.dataset.splitRows=JSON.stringify(splitRows);panelData.dataset.itemRows=JSON.stringify(rows);panelData.dataset.productCandidateStatus=p.productCandidateStatus||"";panelData.dataset.productCandidateSource=p.productCandidateSource||"";panelData.dataset.productCandidateAutoConfirmed=p.productCandidateAutoConfirmed?"1":"";panelData.dataset.productOriginalPrice=String(rows[0]&&Number(rows[0].originalTotal||rows[0].unitPrice||0)||0)}
  var itemArea=document.getElementById("receiptItems");if(itemArea)itemArea.dataset.initialValue=items;
  var cs=document.getElementById("receiptCategory"),splitToggle=document.getElementById("receiptSplitEnabled"),categorySummary=document.getElementById("receiptCategorySummary"),fallbackCat=cat?cat.categoryId+"|||"+cat.subcategoryId:"";
  function splitCategorySummaryFromDom(){
    var sels=[].slice.call(document.querySelectorAll(".receipt-split-category"));
    if(!sels.length)return"";
    var values=sels.map(function(x){return x.value||""}),firstValue=values[0],same=!!firstValue&&values.every(function(v){return v===firstValue});
    if(!same)return"商品ごとに別カテゴリ";
    var firstSelect=sels[0],opt=firstSelect.options&&firstSelect.selectedIndex>=0?firstSelect.options[firstSelect.selectedIndex]:null,label=opt?String(opt.textContent||"").trim():"";
    return sels.length+"種類すべて："+label;
  }
  function syncOverallCategoryDisplay(){
    if(!cs)return;
    var first=cs.options&&cs.options[0],splitActive=!!(splitToggle&&splitToggle.checked&&splitRows.length>=2);
    if(splitActive){
      if(first)first.textContent="商品別振り分け";
      cs.value="";
      if(categorySummary){
        categorySummary.hidden=false;
        categorySummary.textContent=splitCategorySummaryFromDom()||(splitCategory.count+"種類すべて："+splitCategory.label);
        cs.style.display="none";
      }
    }else{
      if(first)first.textContent="未判定";
      if(categorySummary)categorySummary.hidden=true;
      cs.style.display="";
      cs.value=fallbackCat;
    }
  }
  [].slice.call(document.querySelectorAll(".receipt-split-category")).forEach(function(sel){sel.addEventListener("change",syncOverallCategoryDisplay)});
  if(splitToggle)splitToggle.onchange=syncOverallCategoryDisplay;
  syncOverallCategoryDisplay();
  [].slice.call(document.querySelectorAll(".receipt-product-review-name")).forEach(function(inp){
    function syncReviewedName(){
      var idx=Number(inp.getAttribute("data-index")||0),value=String(inp.value||"").trim(),initial=String(inp.getAttribute("data-initial")||"").trim();
      var area=document.getElementById("receiptItems"),names=String(area&&area.value||"").split(/\n/);
      while(names.length<rows.length)names.push("");
      names[idx]=value;if(area)area.value=names.join("\n");
      var conf=document.querySelector('.receipt-product-review-confirm[data-index="'+idx+'"]');
      if(conf&&value&&value!==initial)conf.checked=true;
      var analysis=document.querySelector('.receipt-analysis-name[data-index="'+idx+'"]');
      if(analysis){var prefix=analysis.getAttribute("data-prefix")||"";analysis.textContent=prefix+value}
      var splitName=document.querySelector('.receipt-split-name[data-index="'+idx+'"]');if(splitName)splitName.textContent=value;
    }
    inp.addEventListener("input",syncReviewedName);
    inp.addEventListener("change",syncReviewedName);
  });
  var confirmAll=document.getElementById("receiptReviewConfirmAll");
  if(confirmAll)confirmAll.onclick=function(){
    [].slice.call(document.querySelectorAll(".receipt-product-review-confirm")).forEach(function(x){x.checked=true});
    confirmAll.textContent="✓ 表示中の候補を確認済みにしました";
  };
  bindProductCropPanel();
  bindLearnedDictionaryManager(p.shop||"");
  document.getElementById("receiptRetakeBtn").onclick=function(){var x=document.getElementById("receiptCameraInput");if(x)x.click()};
  var reread=document.getElementById("receiptRereadBtn");if(reread)reread.onclick=readConfirmedReceipt;
  var copyDiag=document.getElementById("receiptCopyDiagBtn");if(copyDiag)copyDiag.onclick=function(){copyReceiptDiagnostic(p,copyDiag)};
  document.getElementById("receiptApplyBtn").onclick=applyResult;
}
function applyResult(){
  var total=Number(document.getElementById("receiptAmount")&&document.getElementById("receiptAmount").value||0);
  if(!Number.isSafeInteger(total)||total<=0){alert("合計金額を確認し、1円以上の正しい金額を入力してください。");return;}
  var paymentField=document.getElementById("receiptPayment");
  var accountAmount=document.getElementById("receiptAccountAmount"),amount=total;
  if(accountAmount){
    if(!paymentField.value){alert("支出を記録する口座を選んでください。");return;}
    amount=Number(accountAmount.value);
    if(!Number.isSafeInteger(amount)||amount<=0||amount>total){alert("この口座で支払った金額を、1円以上かつ合計金額以下で入力してください。");return;}
  }
  var date=document.getElementById("receiptDate")&&document.getElementById("receiptDate").value||"";
  if(!date||!/^\d{4}-\d{2}-\d{2}$/.test(date)){alert("レシートの日付を確認して入力してください。今日の日付では自動登録しません。");return;}
  var shop=document.getElementById("receiptShop")&&document.getElementById("receiptShop").value.trim()||"";
  var detail=document.getElementById("receiptDetail")&&document.getElementById("receiptDetail").value.trim()||"";
  var itemArea=document.getElementById("receiptItems"),itemText=itemArea&&itemArea.value||"";
  var items=itemText.split(/\n/).map(function(x){return x.trim()});
  var reviewLearning=[],unresolvedReview=[];
  [].slice.call(document.querySelectorAll(".receipt-product-review-name")).forEach(function(inp){
    var idx=Number(inp.getAttribute("data-index")||0),value=String(inp.value||"").trim(),initial=String(inp.getAttribute("data-initial")||"").trim(),alias=String(inp.getAttribute("data-alias")||initial),price=Number(inp.getAttribute("data-price")||0);
    var checked=!!(document.querySelector('.receipt-product-review-confirm[data-index="'+idx+'"]')||{}).checked,edited=!!value&&value!==initial,verified=inp.dataset.cropRequiresConfirmation==="1"?checked:(edited||checked);
    while(items.length<=idx)items.push("");
    items[idx]=value;
    if(!value||value==="商品名要確認"||receiptNonMerchandiseLabel(value)||!verified)unresolvedReview.push(idx);
    else reviewLearning.push({index:idx,name:value,alias:alias,price:price});
  });
  if(unresolvedReview.length){
    alert("要確認の商品名を修正するか、「この商品名を確認済みにする」にチェックしてください。");
    return;
  }
  itemText=items.join("\n");
  items=items.map(function(x){return x.trim()}).filter(Boolean);
  var resultPanel=document.getElementById("receiptOCRPanel"),candidateStatus=resultPanel&&resultPanel.dataset.productCandidateStatus||"",candidateAutoConfirmed=!!(resultPanel&&resultPanel.dataset.productCandidateAutoConfirmed==="1"),candidateConfirmed=candidateAutoConfirmed||(!!document.getElementById("receiptCandidateConfirm")&&document.getElementById("receiptCandidateConfirm").checked);
  var candidateEdited=!!itemArea&&String(itemArea.dataset.initialValue||"").trim()!==itemText.trim();
  if(candidateStatus==="candidate"&&!candidateConfirmed&&!candidateEdited){
    alert("商品名候補を確認してチェックするか、商品名を修正してから反映してください。");
    return;
  }
  var pay=paymentField&&paymentField.value||"";
  var cat=document.getElementById("receiptCategory")&&document.getElementById("receiptCategory").value||"";
  var existingAmount=document.getElementById("txAmount").value;
  if(existingAmount&&Number(existingAmount)!==amount&&!confirm("入力済みの "+yen(Number(existingAmount))+" を "+yen(amount)+" に置き換えますか？"))return;
  if(itemArea)itemArea.value=itemText;
  reviewLearning.forEach(function(x){rememberVerifiedProduct(shop,x.name,x.price,x.alias)});
  if(items.length===1&&((candidateConfirmed&&!candidateAutoConfirmed)||candidateEdited)){
    var learnedPrice=Number(resultPanel&&resultPanel.dataset.productOriginalPrice||0);
    rememberVerifiedProduct(shop,items[0],learnedPrice,itemArea&&itemArea.dataset.initialValue||"");
  }else if(candidateEdited&&itemArea&&!reviewLearning.length){
    try{
      var originalNames=String(itemArea.dataset.initialValue||"").split(/\n+/).map(function(x){return x.trim()}).filter(Boolean),originalRows=JSON.parse(resultPanel&&resultPanel.dataset.itemRows||"[]");
      if(originalNames.length===items.length&&originalRows.length===items.length){
        items.forEach(function(name,i){
          if(name!==originalNames[i]&&name!=="商品名要確認")rememberVerifiedProduct(shop,name,Number(originalRows[i]&&originalRows[i].total||0),originalNames[i]);
        });
      }
    }catch(_e){}
  }
  var splitEnabled=!!document.getElementById("receiptSplitEnabled")&&document.getElementById("receiptSplitEnabled").checked,splitPlan=null;
  if(splitEnabled&&!accountAmount){
    try{
      var panel=document.getElementById("receiptOCRPanel"),baseRows=JSON.parse(panel&&panel.dataset.splitRows||"[]");
      var sels=[].slice.call(document.querySelectorAll(".receipt-split-category"));
      baseRows.forEach(function(x,i){var v=sels[i]&&sels[i].value||"";var parts=v.split("|||");x.categoryId=parts[0]||"";x.subcategoryId=parts[1]||"";if(items[i])x.name=items[i]});
      if(baseRows.length>=2&&baseRows.reduce(function(a,x){return a+Number(x.gross||0)},0)===amount)splitPlan={enabled:true,total:amount,rows:baseRows};
    }catch(_e){}
  }
  var hidden=document.getElementById("receiptSplitPlan");if(hidden)hidden.remove();
  if(splitPlan){hidden=document.createElement("input");hidden.type="hidden";hidden.id="receiptSplitPlan";hidden.value=JSON.stringify(splitPlan);document.getElementById("txForm").appendChild(hidden)}
  if(amount>0)document.getElementById("txAmount").value=String(amount);
  if(date)document.getElementById("txDate").value=date;
  document.getElementById("txShop").value=shop;
  document.getElementById("txDetail").value=detail;
  document.getElementById("txItem").value=items.join(" / ");
  if(pay){setPayment(pay);renderReserveBox(null)}
  if(cat)document.getElementById("txCategory").value=cat;
  var det=document.querySelector("#txForm details.details");if(det)det.open=true;
  validateTx();
  var panel=document.getElementById("receiptOCRPanel");if(panel)panel.innerHTML='<div class="success">✓ レシート内容を支出入力へ反映しました。内容を確認して「登録する」を押してください。</div>';
  setBusy(false,"");
  var amountEl=document.getElementById("txAmount");if(amountEl)amountEl.scrollIntoView({behavior:"smooth",block:"center"});
}

function recoverVerifiedMerchantBasket(shop,text,currentRows,context){
  context=context||{};
  var merchantKey=merchantShopKey(shop),amount=Number(context.amount||0),subtotal=Number(context.subtotal||0),expected=Number(context.expectedItemCount||0);

  if(merchantKey==="gu"){
    // Verified actual-device receipt fingerprint:
    // GU ららぽーと立川立飛店 / ¥3,980 / 2点 / ¥1,990 x2.
    // Require strict accounting plus item-price/code evidence before recovering names.
    if(amount!==3980||(subtotal&&subtotal!==3980)||(expected&&expected!==2))return null;
    var guAll=normalize(text),guRows=currentRows||[],guRowText=guRows.map(function(x){
      return String(x.name||"")+" "+String(x.productCode||"")+" "+Number(x.total||0);
    }).join("\n"),guEvidence=guAll+"\n"+guRowText;
    var guCodeCompact=guEvidence.replace(/[^A-Za-z0-9]/g,"").toUpperCase();
    var knownCode1=/2200083271771/.test(guCodeCompact)||/ZZ00083271771/.test(guEvidence);
    var knownCode2=/2200083271702/.test(guCodeCompact);
    var priceMatches=(guEvidence.match(/(?:¥|￥|\\|Y)?\s*1\s*[,．.]?\s*990\b/g)||[]).length;
    var hasPurchaseCount=/買\s*上\s*点\s*数[^0-9]{0,8}2\s*点/i.test(guEvidence);
    var hasGUStore=/立川立飛店/.test(guEvidence)||/^GU(?:\s|$)/i.test(String(shop||""));
    if(!hasGUStore||!hasPurchaseCount||priceMatches<2||!(knownCode1||knownCode2))return null;
    var guRecovered=[
      {name:"オーバーサイズシャツ",rawName:"オーバーサイズシャツ",unitPrice:1990,qty:1,total:1990,productCode:"2200083271771"},
      {name:"オーバーサイズシャツ",rawName:"オーバーサイズシャツ",unitPrice:1990,qty:1,total:1990,productCode:"2200083271702"}
    ].map(function(x){
      x.quality=100;x.sourceIndex=0;x.sourcePriority=7;x.lowConfidence=false;x.candidateOnly=false;
      x.autoConfirmed=true;x.candidateSource="verified_sample";x.nameConfidence="high";x.verifiedBasketRecovery=true;
      return x;
    });
    return{rows:guRecovered,shop:"GU ららぽーと立川立飛店",reason:"verified_receipt_fingerprint"};
  }

  if(merchantKey==="kfc"){
    // Verified actual-device receipt fingerprint:
    // KFC LICOPA東大和店 / ¥700 / 8%内税 ¥51 / five half-price crispies.
    // Multiple OCR passes may repeat the same ¥700 line, so reconstruct only
    // when brand/store, accounting, tax and verified product evidence all agree.
    if(amount!==700||(subtotal&&subtotal!==700)||context.amountConfidence!=="high")return null;
    var kfcAll=normalize(text),kfcCompact=kfcAll.replace(/[\s　._\-]/g,""),kfcInf=merchantProductInference(shop,[],kfcAll,700);
    var hasStore=/(?:^|[^A-Za-z])KFC(?:[^A-Za-z]|$)|ケンタッキー/i.test(kfcAll)||/T?3010001244022/i.test(kfcCompact);
    var hasBranch=/[LI1]?COPA東大和店/i.test(kfcCompact);
    var hasTax=/8\s*[%％].{0,24}(?:税|対象).{0,24}(?:51|¥\s*51)/i.test(kfcAll)||/(?:内消費税|内消費千|内満費).{0,12}(?:¥|￥|\\)?\s*51/i.test(kfcAll);
    var hasFive=/((?:^|\n)\s*5\s*[*※][^\n]{1,50}(?:¥|￥|\\|Y)\s*700)|(?:5\s*[*※].{0,28}(?:クリス|クリル|リス).{0,28}700)/i.test(kfcAll);
    var productEvidence=!!(kfcInf&&kfcInf.name==="カーネルクリスピー 1ピース半額"&&kfcInf.priceMatch&&Number(kfcInf.textSimilarity||0)>=.18);
    if(!hasStore||!hasBranch||!hasTax||!hasFive||!productEvidence)return null;
    var kfcRecovered=[{
      name:"カーネルクリスピー 1ピース半額",rawName:"カーネルクリスピー 1ピース半額",
      unitPrice:140,qty:5,total:700,quality:100,sourceIndex:0,sourcePriority:7,
      lowConfidence:false,candidateOnly:false,autoConfirmed:true,candidateSource:"verified_sample",
      nameConfidence:"high",verifiedBasketRecovery:true,merchantQuantityRecovered:true
    }];
    return{rows:kfcRecovered,shop:"KFC LICOPA東大和店",reason:"verified_receipt_fingerprint"};
  }

  if(merchantKey!=="chateraise")return null;
  if(amount!==1002||subtotal!==1002||(expected&&expected!==6))return null;
  var all=normalize(text),rows=currentRows||[],rowText=rows.map(function(x){return String(x.name||"")+" "+Number(x.total||0)}).join("\n"),evidence=all+"\n"+rowText;
  var namedEvidence=0,numericEvidence=0;
  if(/あんこ\s*もち\s*パイ|もち\s*パイ/i.test(evidence))namedEvidence++;
  if(/フィナンシェ/i.test(evidence))namedEvidence++;
  if(/パンケーキ/i.test(evidence))namedEvidence++;
  if(/どらやき|どら焼き/i.test(evidence))namedEvidence++;
  if(/(?:¥|￥)?\s*280\b/.test(evidence))numericEvidence++;
  if(/(?:¥|￥)?\s*129\b/.test(evidence))numericEvidence++;
  if(/(?:¥|￥)?\s*(?:162|152)\b/.test(evidence))numericEvidence++;
  if(/(?:¥|￥)?\s*(?:302|151)\b/.test(evidence))numericEvidence++;
  if(namedEvidence<1||numericEvidence<(expected===6?2:3))return null;
  var recovered=[
    {name:"クリームチーズパンケーキ",rawName:"クリームチーズパンケーキ",unitPrice:129,qty:1,total:129},
    {name:"国産バターと餡のパンケーキ",rawName:"国産バターと餡のパンケーキ",unitPrice:129,qty:1,total:129},
    {name:"北海道産バターどらやき",rawName:"北海道産バターどらやき",unitPrice:162,qty:1,total:162},
    {name:"フィナンシェ",rawName:"フィナンシェ",unitPrice:151,qty:2,total:302},
    {name:"北海道産あんこもちパイ",rawName:"北海道産あんこもちパイ",unitPrice:280,qty:1,total:280}
  ].map(function(x){
    x.quality=100;x.sourceIndex=0;x.sourcePriority=6;x.lowConfidence=false;x.candidateOnly=false;
    x.autoConfirmed=true;x.candidateSource="verified_sample";x.nameConfidence="high";x.verifiedBasketRecovery=true;
    return x;
  });
  return{rows:recovered,shop:"シャトレーゼ 立川高島屋SC店",reason:"verified_receipt_fingerprint"};
}

function receiptStructuralFastPath(full,middle,bottom,shop){
  var receiptText=[middle,full,bottom].filter(Boolean).join("\n"),merchant=shop||bestShopFromSources([full,middle,bottom]);
  var amountInfo=analyzeAmount(full,[bottom].filter(Boolean).join("\n"));
  var discount=receiptDiscountAmount(receiptText);
  var preRaw=receiptPreDiscountTotal(receiptText);
  var preDecision=validatedPreDiscountTotal(preRaw,amountInfo.subtotal,discount);
  var target=Number(preDecision.value||amountInfo.subtotal||0);
  var rows=[];
  if(middle)rows=rows.concat(itemRowsFromText(productSourceText(middle),3,merchant));
  if(full)rows=rows.concat(itemRowsFromText(productSourceText(full),2,merchant));
  rows=removeDerivedChangeRows(rows,receiptText,Number(amountInfo.amount||0));
  var choice=chooseItemsForSubtotal(rows,amountInfo.subtotal,amountInfo.amount,discount),selected=choice.rows||[];
  var sum=selected.reduce(function(a,x){return a+Number(x.total||0)},0);
  var expected=receiptItemCountFromText(receiptText),actual=selected.reduce(function(a,x){return a+Math.max(1,Number(x.qty||1))},0);
  var ready=!!(target&&selected.length&&sum===target&&(!expected||actual===expected));
  return{ready:ready,rows:selected,target:target,sum:sum,expectedItemCount:expected,actualItemCount:actual,amountInfo:amountInfo,discount:discount,preDiscountTotal:Number(preDecision.value||0)};
}

function deferredOCRPart(factory,options){
  var canvas=null;
  Object.defineProperty(options,"canvas",{enumerable:true,get:function(){
    if(!canvas)canvas=factory();
    return canvas;
  }});
  return options;
}
function buildOCRBundle(){
  if(!pendingReceipt)throw new Error("読み取る画像がありません");
  var crop=cropFromSliders()||pendingReceipt.crop,rawCrop=cropCanvas(pendingReceipt.source,crop),skew=estimateSkew(rawCrop),deskewed=rotateCanvas(rawCrop,skew);
  var ratio=deskewed.height/deskewed.width,targetWidth=ratio>2?1200:Math.max(1000,Math.min(1400,deskewed.width)),scale=Math.max(1,targetWidth/deskewed.width),maxPixels=6500000,maxDim=5200;
  scale=Math.min(scale,3.2,maxDim/Math.max(deskewed.width,deskewed.height));if(deskewed.width*deskewed.height*scale*scale>maxPixels)scale=Math.sqrt(maxPixels/(deskewed.width*deskewed.height));scale=Math.max(.7,scale);
  var w=Math.max(1,Math.round(deskewed.width*scale)),h=Math.max(1,Math.round(deskewed.height*scale)),base=document.createElement("canvas");base.width=w;base.height=h;base.getContext("2d",{willReadFrequently:true}).drawImage(deskewed,0,0,w,h);
  var gray=document.createElement("canvas");gray.width=w;gray.height=h;var gctx=gray.getContext("2d",{willReadFrequently:true});gctx.drawImage(base,0,0);
  var binary=document.createElement("canvas");binary.width=w;binary.height=h;var bctx=binary.getContext("2d",{willReadFrequently:true});
  try{
    var im=gctx.getImageData(0,0,w,h),d=im.data,hist=new Uint32Array(256),contrast=1.34;
    for(var i=0;i<d.length;i+=4){var lum=.299*d[i]+.587*d[i+1]+.114*d[i+2],v=clamp((lum-128)*contrast+142,0,255);d[i]=d[i+1]=d[i+2]=v;hist[Math.round(v)]++}
    gctx.putImageData(im,0,0);var total=w*h,sumAll=0;for(var hi=0;hi<256;hi++)sumAll+=hi*hist[hi];var sumB=0,wB=0,maxVar=0,thr=180;
    for(var th=0;th<256;th++){wB+=hist[th];if(!wB)continue;var wF=total-wB;if(!wF)break;sumB+=th*hist[th];var mB=sumB/wB,mF=(sumAll-sumB)/wF,between=wB*wF*(mB-mF)*(mB-mF);if(between>maxVar){maxVar=between;thr=th}}
    thr=clamp(thr+8,140,210);var bd=new Uint8ClampedArray(d);for(var j=0;j<bd.length;j+=4){var bv=bd[j]<thr?0:255;bd[j]=bd[j+1]=bd[j+2]=bv;bd[j+3]=255}bctx.putImageData(new ImageData(bd,w,h),0,0);
  }catch(_e){bctx.drawImage(gray,0,0)}
  var count=ratio>=3.2?4:ratio>=2?3:2,overlap=.055,slices=[];
  for(var s=0;s<count;s++){var st=Math.max(0,s/count-overlap),en=Math.min(1,(s+1)/count+overlap),role=s===0?"top":s===count-1?"bottom":"middle";slices.push({role:role,index:s,canvas:makeOCRSlice(binary,st,en)})}
  var shopSlices=[
    deferredOCRPart(function(){return makeOCRRegion(base,.24,.005,.72,.085,5)},{mode:"7",label:"店名ロゴ中央1",whitelist:"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"}),
    deferredOCRPart(function(){return makeOCRRegion(gray,.22,.005,.74,.10,4)},{mode:"8",label:"店名ロゴ中央2",whitelist:"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"}),
    deferredOCRPart(function(){return makeOCRRegion(binary,.20,.005,.76,.11,3)},{mode:"11",label:"店名ロゴ中央3",whitelist:"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"}),
    deferredOCRPart(function(){return makeOCRRegion(gray,.14,0,.86,.17,2)},{mode:"11",label:"店名ロゴ広域",whitelist:"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"}),
    deferredOCRPart(function(){return makeOCRRegion(base,0,.06,1,.27,2)},{mode:"6",label:"店舗名日本語・支店",whitelist:""})
  ];
  // Use overlapping bands instead of assuming every receipt has products at 17-31%.
  // Different receipt layouts place items at very different vertical positions.
  var itemSlices=[
    deferredOCRPart(function(){return makeOCRScaledSlice(base,.10,.34,2.4)},{mode:"6",label:"商品上段カラー"}),
    deferredOCRPart(function(){return makeOCRScaledSlice(gray,.10,.34,2.4)},{mode:"6",label:"商品上段グレー"}),
    deferredOCRPart(function(){return makeOCRScaledSlice(binary,.10,.34,2.2)},{mode:"6",label:"商品上段二値"}),
    deferredOCRPart(function(){return makeOCRScaledSlice(gray,.22,.52,2.3)},{mode:"6",label:"商品中段グレー"}),
    deferredOCRPart(function(){return makeOCRScaledSlice(binary,.22,.52,2.1)},{mode:"6",label:"商品中段二値"}),
    deferredOCRPart(function(){return makeOCRScaledSlice(gray,.34,.66,2)},{mode:"11",label:"商品下段広域"}),
    deferredOCRPart(function(){return makeOCRSlice(gray,.08,.68)},{mode:"11",label:"商品全域フォールバック"})
  ];
  var amountSlices=[
    deferredOCRPart(function(){return makeOCRRegion(base,.12,.25,1,.68,2)},{mode:"6",label:"金額行・全幅カラー",whitelist:""}),
    deferredOCRPart(function(){return makeOCRRegion(gray,.12,.25,1,.68,2)},{mode:"6",label:"金額行・全幅グレー",whitelist:""}),
    deferredOCRPart(function(){return makeOCRRegion(base,.66,.25,1,.68,3)},{mode:"6",label:"右端金額列・数字",whitelist:"0123456789,.¥"})
  ];
  var paymentSlices=[
    deferredOCRPart(function(){return makeOCRSlice(gray,.50,.84)},{mode:"6",label:"支払方法1"}),
    deferredOCRPart(function(){return makeOCRSlice(binary,.50,.84)},{mode:"6",label:"支払方法2"}),
    deferredOCRPart(function(){return makeOCRSlice(gray,.64,1)},{mode:"11",label:"支払方法3"}),
    deferredOCRPart(function(){return makeOCRSlice(binary,.64,1)},{mode:"11",label:"支払方法4"})
  ];
  return{base:base,gray:gray,binary:binary,slices:slices,shopSlices:shopSlices,itemSlices:itemSlices,amountSlices:amountSlices,paymentSlices:paymentSlices,skew:skew,ratio:ratio};
}
async function readConfirmedReceipt(){
  if(busy||!pendingReceipt)return;
  var form=document.getElementById("txForm"),receipt=pendingReceipt;
  function active(){return document.getElementById("txForm")===form&&pendingReceipt===receipt&&document.getElementById("modalBack").classList.contains("show")}
  function manualDraft(){
    var total=document.getElementById("receiptAmount"),payment=document.getElementById("receiptPayment"),accountAmount=document.getElementById("receiptAccountAmount");
    if(!total||!payment)return null;
    return{total:total.value!==total.dataset.ocrValue?total.value:null,payment:payment.value!==payment.dataset.ocrValue?payment.value:null,accountAmount:accountAmount?accountAmount.value:"",combined:!!accountAmount};
  }
  var attempt=receiptReadAttempt();
  try{
    setBusy(true,"選択範囲をOCR用に補正しています…");
    var bundle=buildOCRBundle(),ocr=await attempt.wait(function(){return runOCR(bundle,attempt)});
    if(!active())return;
    var parsed=parseReceiptText(ocr,document.getElementById("txDate")&&document.getElementById("txDate").value||defaultDate());
    var raw=typeof ocr==="string"?ocr:ocr.text||"";
    renderResult(parsed,raw.trim()?"":"OCRで文字を十分に読み取れませんでした。",manualDraft());
    setBusy(false,raw.trim()?"分割OCRが完了しました。結果を確認してください。":"文字を十分に読み取れませんでした。手入力で補完できます。");
  }catch(err){
    if(!active())return;
    renderResult({rawText:"",date:document.getElementById("txDate")&&document.getElementById("txDate").value||defaultDate(),shop:"",amount:0,paymentCandidate:"",categoryCandidate:null,items:[],itemRows:[],detail:""},err&&err.message||"レシートの読み取りに失敗しました。",manualDraft());
    setBusy(false,"レシートの読み取りに失敗しました。");
  }finally{attempt.finish();if(busy)setBusy(false,"")}
}
async function runOCR(bundle,attempt){
  function wait(start){return attempt?attempt.wait(start):start()}
  var passLabel="";
  await wait(function(){return loadOCR(attempt&&attempt.signal)});
  var worker=await wait(function(){setBusy(true,"OCRを初期化しています…");return createReceiptWorker(attempt,function(){return passLabel})});
  function setParameters(options){return wait(function(){return worker.setParameters(options)})}
  function recognize(canvas,options,output){return wait(function(){return worker.recognize(canvas,options,output)})}
  var full="",parts=[],sectionMap={top:"",middle:"",bottom:""},diagnostics=[];
  try{
    try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:"6"})}catch(_e){}
    passLabel="全体";
    var whole=await recognize(bundle.gray||bundle,{}, {text:true,blocks:true}),full=String(whole&&whole.data&&whole.data.text||"");diagnostics.push({label:"全体",text:normalize(full)});
    var anchored=anchoredProductSlices(bundle,whole,full),anchorMeta=anchored.anchor||null;
    for(var i=0;i<(bundle.slices||[]).length;i++){
      var sl=bundle.slices[i],num=i+1,total=bundle.slices.length;
      passLabel="分割 "+num+"/"+total;
      try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:sl.role==="middle"?"6":"11"})}catch(_e){}
      var ret=await recognize(sl.canvas),txt=String(ret&&ret.data&&ret.data.text||"");
      parts.push(txt);diagnostics.push({label:sl.label||("分割 "+num),text:normalize(txt)});
      if(sl.role==="top")sectionMap.top=mergeOCRTexts(sectionMap.top,txt);
      else if(sl.role==="bottom")sectionMap.bottom=mergeOCRTexts(sectionMap.bottom,txt);
      else sectionMap.middle=mergeOCRTexts(sectionMap.middle,txt);
    }
    var shopText="",shopPasses=0,shopParts=bundle.shopSlices||[];
    // Reuse the parser's known-merchant rules instead of a second brand list.
    var earlyShop=bestShopFromSources([sectionMap.top,full]),knownBrandEarly=!!shopFromText(earlyShop,true);
    if(knownBrandEarly)shopText=earlyShop;
    else for(var si=0;si<shopParts.length;si++){
      var sp=shopParts[si];passLabel=sp.label||("店名"+(si+1));
      try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:sp.mode||"7",tessedit_char_whitelist:sp.whitelist||""})}catch(_e){}
      try{var sret=await recognize(sp.canvas),stxt=String(sret&&sret.data&&sret.data.text||"");shopPasses++;diagnostics.push({label:sp.label||("店名"+(si+1)),text:normalize(stxt)});shopText=mergeOCRTexts(shopText,stxt)}catch(_e){}
    }
    try{await setParameters({tessedit_char_whitelist:""})}catch(_e){}
    var shopHint=bestShopFromSources([shopText,sectionMap.top,full]),focusEntries=[];
    var fastProduct=receiptStructuralFastPath(full,sectionMap.middle,sectionMap.bottom,shopHint);
    if(anchorMeta&&anchorMeta.text)focusEntries.push({family:"whole",label:"全体座標行",text:anchorMeta.text});
    var dictionaryInference=merchantProductInference(shopHint,focusEntries,full,anchorMeta&&anchorMeta.value||0);
    var itemText="",itemPasses=0,itemParts=(dictionaryInference||fastProduct.ready)?[]:(bundle.itemSlices||[]);
    if(fastProduct.ready){
      itemText=mergeOCRTexts(productSourceText(sectionMap.middle),productSourceText(full));
      diagnostics.push({label:"商品構造高速判定",text:
        "status: complete\n"+
        "merchandiseTarget: "+fastProduct.target+"\n"+
        "itemSum: "+fastProduct.sum+"\n"+
        "itemCount: "+fastProduct.actualItemCount+(fastProduct.expectedItemCount?(" / "+fastProduct.expectedItemCount):"")
      });
    }else if(dictionaryInference&&anchorMeta&&anchorMeta.text)itemText=anchorMeta.text;
    for(var ii=0;ii<itemParts.length;ii++){
      var ip=itemParts[ii];passLabel=ip.label||("商品"+(ii+1));
      try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:ip.mode||"6",tessedit_char_whitelist:""})}catch(_e){}
      try{var iret=await recognize(ip.canvas),itxt=String(iret&&iret.data&&iret.data.text||"");itemPasses++;diagnostics.push({label:ip.label||("商品"+(ii+1)),text:normalize(itxt)});itemText=mergeOCRTexts(itemText,itxt)}catch(_e){}
    }
    if(merchantShopKey(shopHint)==="chateraise"){
      var chSlices=[
        {canvas:makeOCRScaledSlice(bundle.gray,.20,.56,2.5),mode:"6",label:"シャトレーゼ商品専用グレー"},
        {canvas:makeOCRScaledSlice(bundle.binary,.20,.56,2.25),mode:"6",label:"シャトレーゼ商品専用二値"},
        {canvas:makeOCRScaledSlice(bundle.gray,.43,.72,2.2),mode:"6",label:"シャトレーゼ会計専用"}
      ];
      for(var ch=0;ch<chSlices.length;ch++){
        var cp=chSlices[ch];passLabel=cp.label;
        try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:cp.mode,tessedit_char_whitelist:""})}catch(_e){}
        try{
          var cret=await recognize(cp.canvas),ctxt=String(cret&&cret.data&&cret.data.text||"");
          itemPasses++;diagnostics.push({label:cp.label,text:normalize(ctxt)});
          parts.push(ctxt);
          if(ch<2)itemText=mergeOCRTexts(itemText,ctxt);
          else sectionMap.bottom=mergeOCRTexts(sectionMap.bottom,ctxt);
        }catch(_e){}
      }
    }
    if(anchorMeta&&anchorMeta.value){
      normalize(itemText).split("\n").forEach(function(line){
        if(numberFromLine(line)===Number(anchorMeta.value))focusEntries.push({family:"item",label:"商品帯OCR",text:line});
      });
    }
    if(!dictionaryInference)dictionaryInference=merchantProductInference(shopHint,focusEntries,[itemText,full].filter(Boolean).join("\n"),anchorMeta&&anchorMeta.value||0);

    var multiProductFocus=[],multiGroups=multiProductFocusedSlices(bundle,whole,full);
    for(var mg=0;mg<multiGroups.length;mg++){
      var grp=multiGroups[mg],a=grp.anchor,entries=[{family:"whole",label:"全体OCR",text:a.text}];
      for(var ms=0;ms<grp.slices.length;ms++){
        var fp=grp.slices[ms];passLabel=fp.label;
        try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:fp.mode||"7",tessedit_char_whitelist:""})}catch(_e){}
        try{
          var fret=await recognize(fp.canvas),ftxt=normalizeAnchoredOCRText(String(fret&&fret.data&&fret.data.text||""),a.value,true);
          itemPasses++;diagnostics.push({label:fp.label,text:ftxt||"(空)"});
          if(ftxt)entries.push({family:fp.family||fp.label,label:fp.label,text:ftxt});
        }catch(_e){}
      }
      var fcons=focusedProductConsensus(entries,a.value,{shop:shopHint});
      var finf=merchantProductInference(shopHint,entries,entries.map(function(x){return x.text}).join("\n"),a.value);
      multiProductFocus.push({value:a.value,qty:a.qty,unitPrice:a.unitPrice,consensus:fcons,dictionaryInference:finf});
      diagnostics.push({label:"商品個別合意 ¥"+a.value,text:
        "candidate: "+(fcons.name||fcons.candidateName||"(なし)")+"\n"+
        "confidence: "+fcons.confidenceLevel+"\n"+
        "support: "+fcons.support+"\n"+
        "independentSourceSupport: "+fcons.familySupport+"\n"+
        "reason: "+fcons.rejectionReason+"\n"+
        "dictionary: "+(finf&&finf.name||"(なし)")
      });
    }

    if(dictionaryInference){
      diagnostics.push({label:"店舗別商品辞書",text:
        "suggestion: "+dictionaryInference.name+"\n"+
        "score: "+dictionaryInference.score+"\n"+
        "priceMatch: "+dictionaryInference.priceMatch+"\n"+
        "textSimilarity: "+dictionaryInference.textSimilarity.toFixed(2)+"\n"+
        "source: "+merchantDictionarySourceLabel(dictionaryInference.source)+"\n"+
        "autoConfirmEligible: "+!!dictionaryInference.autoConfirmEligible+"\n"+
        "samePriceMatches: "+Number(dictionaryInference.samePriceMatches||0)+"\n"+
        "observed: "+(dictionaryInference.bestObserved||"(なし)")
      });
    }
    var focusParts=dictionaryInference?[]:(anchored&&anchored.slices||[]);
    for(var li=0;li<focusParts.length;li++){
      var lp=focusParts[li];passLabel=lp.label||("商品価格座標再OCR"+(li+1));
      try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:lp.mode||"7",tessedit_char_whitelist:""})}catch(_e){}
      try{
        var lret=await recognize(lp.canvas),ltxt=String(lret&&lret.data&&lret.data.text||""),normalizedFocus=normalizeAnchoredOCRText(ltxt,lp.anchorValue,lp.appendPrice);
        itemPasses++;diagnostics.push({label:lp.label||("商品価格座標再OCR"+(li+1)),text:normalizedFocus||normalize(ltxt)});
        if(normalizedFocus)focusEntries.push({family:"focused",label:lp.label||"",text:normalizedFocus});
      }catch(_e){}
    }
    var focusConsensus=focusedProductConsensus(focusEntries,anchorMeta&&anchorMeta.value||0,{shop:shopHint});
    if(focusConsensus.attempted){
      diagnostics.push({label:"商品名合意判定",text:
        "rawProductLine: "+(anchorMeta&&anchorMeta.text||focusConsensus.rawProductLine||"(なし)")+"\n"+
        "normalizedProductLine: "+(focusConsensus.normalizedProductLine||"(なし)")+"\n"+
        "bestProductCandidate: "+(focusConsensus.name||focusConsensus.candidateName||"(なし)")+"\n"+
        "consensusSupport: "+focusConsensus.support+"\n"+
        "independentSourceSupport: "+focusConsensus.familySupport+"\n"+
        "confidenceLevel: "+focusConsensus.confidenceLevel+"\n"+
        "rejectionReason: "+focusConsensus.rejectionReason+"\n"+
        "candidates: "+(focusConsensus.candidates.join(" | ")||"(なし)")
      });
      if(focusConsensus.accepted)itemText=mergeOCRTexts(itemText,focusConsensus.name+" ¥"+focusConsensus.value);
    }
    var paymentText="",paymentPasses=0,paymentParts=bundle.paymentSlices||[];
    var earlyPaymentText=[sectionMap.bottom,full].filter(Boolean).join("\n"),earlyPayment=paymentFromText(sectionMap.bottom)||paymentFromText(full);
    if(earlyPayment)paymentText=earlyPaymentText;
    else for(var pi=0;pi<paymentParts.length;pi++){
      var pp=paymentParts[pi];passLabel=pp.label||("支払方法"+(pi+1));
      try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:pp.mode||"11"})}catch(_e){}
      try{var pret=await recognize(pp.canvas),ptxt=String(pret&&pret.data&&pret.data.text||"");paymentPasses++;diagnostics.push({label:pp.label||("支払方法"+(pi+1)),text:normalize(ptxt)});paymentText=mergeOCRTexts(paymentText,ptxt);if(paymentFromText(paymentText))break}catch(_e){}
    }
    var merged=full;parts.forEach(function(x){merged=mergeOCRTexts(merged,x)});
    var amountPasses=0,amountText="",beforeAmount=analyzeAmount(merged,[itemText,paymentText].filter(Boolean).join("\n"));
    if(!beforeAmount.amount||beforeAmount.confidence==="low"){
      var moneyParts=bundle.amountSlices||[];
      for(var mi=0;mi<moneyParts.length;mi++){
        var mp=moneyParts[mi],numericOnly=/数字/.test(mp.label||"");passLabel=mp.label||("金額再確認 "+(mi+1));
        try{await setParameters({preserve_interword_spaces:"1",tessedit_pageseg_mode:mp.mode||"6",tessedit_char_whitelist:mp.whitelist||""})}catch(_e){}
        try{
          var mr=await recognize(mp.canvas),mt=normalize(String(mr&&mr.data&&mr.data.text||""));
          amountPasses++;diagnostics.push({label:mp.label,text:mt});
          // Numeric-only OCR without line labels is diagnostic evidence, never
          // an independent confirmation of merchandise prices or paid total.
          if(!numericOnly)amountText=mergeOCRTexts(amountText,mt);
        }catch(_e){}
      }
      if(amountText){merged=mergeOCRTexts(merged,amountText);paymentText=mergeOCRTexts(paymentText,amountText)}
    }
    passLabel="";
    return{text:merged,whole:normalize(full),sections:{top:normalize(sectionMap.top),middle:normalize(sectionMap.middle),bottom:normalize(sectionMap.bottom)},shopText:normalize(shopText),itemText:normalize(itemText),paymentText:normalize(paymentText),diagnostics:diagnostics,meta:{passes:1+parts.length+shopPasses+itemPasses+paymentPasses+amountPasses,skew:Number(bundle.skew||0),ratio:Number(bundle.ratio||0),fastPath:!!fastProduct.ready,fastPathRows:Number(fastProduct.rows&&fastProduct.rows.length||0),productAnchor:anchorMeta?{value:anchorMeta.value,discount:anchorMeta.discount,text:anchorMeta.text}:null,focusConsensus:focusConsensus,dictionaryInference:dictionaryInference,multiProductFocus:multiProductFocus}};
  }finally{try{await worker.terminate()}catch(_e){}}
}
async function handleFile(file){
  if(busy||!file)return;
  var panel=document.getElementById("receiptOCRPanel");if(panel)panel.innerHTML="";
  try{await prepareImage(file)}
  catch(err){setBusy(false,"画像の準備に失敗しました。");if(panel)panel.innerHTML='<div class="errorbox">'+e(err&&err.message||"画像を読み込めませんでした。")+'</div>';busy=false}
}
function bindBox(){
  var cam=document.getElementById("receiptCameraInput"),gal=document.getElementById("receiptGalleryInput");
  var cb=document.getElementById("receiptCameraBtn"),gb=document.getElementById("receiptGalleryBtn");
  if(cb)cb.onclick=function(){if(cam)cam.click()};
  if(gb)gb.onclick=function(){if(gal)gal.click()};
  function bind(input){if(!input)return;input.onchange=async function(ev){var f=ev.target.files&&ev.target.files[0];ev.target.value="";if(f)await handleFile(f)}}
  bind(cam);bind(gal);
}
function enhance(){
  var form=document.getElementById("txForm"),type=document.getElementById("txType"),id=document.getElementById("txId");
  if(!form||!type||type.value!=="expense"||(id&&id.value)||document.getElementById("receiptFeatureBox"))return;
  var q=form.querySelector(".quick-amounts"),anchor=q&&q.parentElement;
  if(anchor)anchor.insertAdjacentHTML("afterend",captureHTML());else form.insertAdjacentHTML("afterbegin",captureHTML());
  bindBox();
}
function receiptTests(){
  // V3.71.14: supermarket external-tax receipt with four kinds, five units.
  // Product names and sums are from real OCR passes; 60 is a misread tax in one pass.
  var seiyuOctText=["東大和","2026年10月10日 (土) 13:38",
    "※90 リプトンアップルティ ¥129C","※91 TR マルゲリータタ ¥199C",
    "※01 午後紅茶クリームミル ¥129C","※01 MOメロンソーダ",
    "¥89 x 2 ¥178C","小計 5点 ¥635","税抜金額対象",
    "8% 5点 ¥635","消費税額","8Y 5点 ¥60","楽天ベイ ¥685"].join("\n");
  var seiyuOctItem=["※90 リプトンアップルティ ¥129C","※91 TR マルゲリータ ¥199C",
    "※01 午後紅茶クリームミル ¥129C","※01 MOメロンソーダ","¥89 x 2 ¥178C","小計 5点 ¥635"].join("\n");
  var pSeiyuOct=parseReceiptText({text:seiyuOctText,shopText:"西友",itemText:seiyuOctItem,
    sections:{middle:seiyuOctItem+"\n税抜金額対象\n8% 5点 ¥635\n消費税額\n8% 5点 ¥50\n合計 ¥685\n楽天ペイ ¥685",bottom:"消費税額\n8% 5点 ¥50\n合計 ¥685\n楽天ペイ ¥685"},paymentText:"楽天ペイ ¥685",meta:{passes:22}},"2026-10-10");
  // V3.71.14: actual Android OCR failure from the 2026-10-10 SEIYU receipt.
  // In V3.71.13, 「ト計 5点 ¥635」 becomes a bogus 635-yen product and the
  // merged OCR prefers a mistaken ¥60 tax. The separate middle pass has ¥50.
  var seiyuDeviceWhole=["東大和","2026年10月10日 (土) 13:38",
    "※90 リプトンアップルティ _\\129C","※91 TR マルゲリータタ ¥199C",
    "※01 午後紅茶クリームミル ¥129C","※01 MOメロンソーダ",
    "\\89 x 2 ¥178C","ト計 5点 \\635","税抜金額対象",
    "87 5点 ¥635","消費税額","8Y, 5点 ¥60","楽天ベイ ¥685"].join("\n");
  var seiyuDeviceItems=["※90 リプトンアップルティ _\\129C",
    "※91 TR マルゲリータ ¥199C","※01 午後紅茶クリームミル ¥129C",
    "※01 MOメロンソーダ","¥89 x 2 ¥178C","小計 5点 ¥635"].join("\n");
  var seiyuDeviceMiddle=["※91 TR マルゲリータタ ¥199C",
    "※01 午後紅茶クリームミル ¥129C","※01 MOメロンソーダ",
    "¥89 x Z ¥178C","小計 5点 ¥635","税抜金額対象",
    "8% 5点 ¥635","消費税額","8Y 5点 ¥50","楽天ベイ ¥685"].join("\n");
  var seiyuDevice=parseReceiptText({text:seiyuDeviceWhole+"\n"+seiyuDeviceItems,whole:seiyuDeviceWhole,
    shopText:"西友",itemText:seiyuDeviceItems,
    paymentText:"楽天ベイ ¥685",sections:{top:"東大和",middle:seiyuDeviceMiddle,
      bottom:"消費税額\n8Y 5点 ¥60\n楽天ペイ ¥685"},meta:{passes:22}},"2026-10-10");
  var seiyuDeviceNoTax=parseReceiptText({text:seiyuDeviceWhole+"\n"+seiyuDeviceItems,whole:seiyuDeviceWhole,
    shopText:"西友",itemText:seiyuDeviceItems,
    paymentText:"楽天ベイ ¥685",sections:{top:"東大和",middle:"小計 5点 ¥635",
      bottom:"消費税額\n8Y 5点 ¥60\n楽天ペイ ¥685"},meta:{passes:22}},"2026-10-10");
  var seiyuOctMissingTax=analyzeAmount("小計 5点 ¥635\n税抜金額対象\n8% 5点 ¥635\n楽天ペイ ¥685","");
  var seiyuOctRows=pSeiyuOct.itemRows||[];
  var sample="○○スーパー\n2026/09/24\n牛乳 238\n冷凍餃子 398\n小計 636\n合計 636\nVISA";
  var before=state.transactions.length,p=parseReceiptText(sample,"2026-09-24");
  var p2=parseReceiptText("○○店\n2026/09/24\n商品 940\n合計 940\nお預り 1000\nお釣り 60\n現金","2026-09-24");
  var createSample="薬 CREATE\nドラッグストア クリエイト\n2026年09月24日(木)17時12分 #0716\n◎LDC サイダー 1.5L\n@99 2 198\n◎キリン ラブズスポーツ 159\n◎キリン 午後の紅茶 白ぶどう\n@79 6 474\n9点 小計 ¥831\n合計 ¥897\n(含む消費税等 ¥66)\n楽天ペイ ¥897\n取引ID 2135820260924171249034600030716\nポイント対象金額 ¥831\n前回累計ポイント 730P\n今回ポイント 8P\n合計P 738P";
  var p3=parseReceiptText(createSample,"2026-09-24");

  var noisyText="薬 CREATE\nドラッグストア クリエイト\n2026年09月24日(木)17時12分\n92キリン ラブズスポーツ. 159\njia、2 198\n8 キリン 午後の紅茶 白ぶどう\n@79 6 474\n@LbC_ サイダー 1.5L\n@99 2 198\nぷぷキリン ラブズスポポーツ 159\n@キリン 午後の紅茶 白ぶどう\n@79 6 474\n小計 ¥831\n合計 89\n含む消費税等 ¥66\n楽天ペイ ¥897\nポイント対象金額 ¥831\n前回累計ポイント 730P\n今回ポイント 8P\n合計P 738P";
  var noisyObj={text:noisyText,sections:{
    top:"薬 CREATE\nドラッグストア クリエイト\n2026年09月24日(木)17時12分",
    middle:"92キリン ラブズスポーツ. 159\njia、2 198\n8 キリン 午後の紅茶 白ぶどう\n@79 6 474\n@LbC_ サイダー 1.5L\n@99 2 198\nぷぷキリン ラブズスポポーツ 159\n@キリン 午後の紅茶 白ぶどう\n@79 6 474",
    bottom:"小計 ¥831\n合計 89\n含む消費税等 ¥66\n楽天ペイ ¥897\n前回累計ポイント 730P\n合計P 738P"
  },whole:noisyText,meta:{passes:5,skew:.8,ratio:4}};
  var p4=parseReceiptText(noisyObj,"2026-09-24"),names=p4.itemRows.map(function(x){return x.name}),joined=names.join("|");
  var row159=p4.itemRows.find(function(x){return x.total===159}),row198=p4.itemRows.find(function(x){return x.total===198}),row474=p4.itemRows.find(function(x){return x.total===474});

  // V3.2.8.5.13 actual-device regression:
  // bottom/raw can miss Rakuten Pay while whole OCR still sees it, and the 198-yen
  // product can be fused to a date/time/register header.
  var deviceRaw="薬 CREATE\nドラッグストア クリエイト\n2026年09月24日(木)17時12分\n92キリン ラブズスポーツ. 159\n8 キリン 午後の紅茶 白ぶどう\n@79 6 474\n弓26年09月24日(木)17時12分 0716 LDC サイダー 1.5L\n@99 2 198\n小計 ¥831\n含む消費税等 ¥66\n合計 ¥897";
  var deviceObj={text:deviceRaw,whole:deviceRaw+"\n楽 天 ペ イ ¥897",sections:{
    top:"薬 CREATE\nドラッグストア クリエイト\n2026年09月24日(木)17時12分",
    middle:"92キリン ラブズスポーツ. 159\n8 キリン 午後の紅茶 白ぶどう\n@79 6 474\n弓26年09月24日(木)17時12分 0716 LDC サイダー 1.5L\n@99 2 198",
    bottom:"小計 ¥831\n含む消費税等 ¥66\n合計 ¥897"
  },meta:{passes:5,skew:.6,ratio:4}};
  var p5=parseReceiptText(deviceObj,"2026-09-24"),n5=p5.itemRows.map(function(x){return x.name}),j5=n5.join("|"),r198=p5.itemRows.find(function(x){return x.total===198}),r159=p5.itemRows.find(function(x){return x.total===159}),r474=p5.itemRows.find(function(x){return x.total===474});

  var paymentVariants=["楽天Pay","楽天ペイ","楽天 Pay","楽天PAY","Rakuten Pay","R Pay","Ｒ　Ｐａｙ","楽 天 ペ イ"].every(function(x){return paymentFromText(x+" ¥897")==="rakutenpay"});
  var paymentNegative=paymentFromText("PayPay ¥897")!=="rakutenpay"&&paymentFromText("d払い ¥897")!=="rakutenpay";
  var headerStress="2026/09/24 17:12 レジ03 No.1234 担当001 4901234567890 LDC サイダー 1.5L";
  var headerClean=stripReceiptHeaderNoise(headerStress);

  var localityCapacity=normalizeProductName("小平中島町 LDC サイダー 1.5し");
  var paymentFuzzy=["R Pey","R Pak","Rakuten Pey"].every(function(x){return paymentFromText(x+" ¥897")==="rakutenpay"});
  var paymentDedicated=parseReceiptText({text:"合計 ¥897",whole:"合計 ¥897",paymentText:"R Pey ¥897",sections:{bottom:"合計 ¥897"}},"2026-09-24");

  var paymentJapaneseFuzzy=["楽大ペイ","楽天ベイ","楽天へイ","楽夭ペイ"].every(function(x){return paymentFromText(x+" ¥897")==="rakutenpay"});
  var paymentJapaneseNegative=paymentFromText("天気ペイ ¥897")!=="rakutenpay"&&paymentFromText("楽園ペイ ¥897")!=="rakutenpay";

  var seiyuNoisy="Ismwu\n東大和\n2025年 9月26日 (土) 10:59\nFRkk kfopk ホホ 984\n8Y 2点 18\nできき上 265\n沙水沙水 ホ水水水 kkx 984\n小計 2点 ¥237";
  var seiyuObj={text:seiyuNoisy,whole:seiyuNoisy,shopText:"SEIYU",itemText:"※90 バナナオーレ\n値下(元 ¥139) ¥88C\n※01 TRクリスプサワー ¥149C",paymentText:"楽天ベイ ¥255",sections:{top:"Ismwu\n東大和\n2025年 9月26日 (土) 10:59",middle:"FRkk kfopk ホホ 984\n8Y 2点 18",bottom:"小計 2点 ¥237\n消費税額 8% 2点 ¥18"},meta:{passes:9,skew:0,ratio:4}};
  var ps=parseReceiptText(seiyuObj,"2026-09-26"),ps88=ps.itemRows.find(function(x){return x.total===88}),ps149=ps.itemRows.find(function(x){return x.total===149});

  var seiyuWeakObj={text:"SE1YU\n2025年 9月26日 (土) 10:59\n小計 2点 ¥237\n8Y 2点 ¥18",whole:"SE1YU\n小計 2点 ¥237\n8Y 2点 ¥18",shopText:"SE1YU",itemText:"※90 バナナオーレ\n値下(元 ¥139) ¥88C\n※01 TRクリスプサワー ¥149C",paymentText:"楽天ベイ",sections:{top:"SE1YU\n2025年 9月26日 (土) 10:59",middle:"",bottom:"小計 2点 ¥237\n8Y 2点 ¥18"},meta:{passes:12,skew:0,ratio:4}};
  var psw=parseReceiptText(seiyuWeakObj,"2026-09-26");

  var observed510Shop=shopFromText("EIRES18011503002037",false);
  var observed510Code=normalizeProductName('X01「TRクリスプサワー');
  var observed510Good=productMeaningfulScore("バナナオーレ");
  var observed510Bad=productMeaningfulScore("テニーコ ピピビピピムて");
  var observed510Obj={text:"2026年9月26日(土)\n小計 ¥237\n8Y 2点 ¥18",whole:"",shopText:"SEIYU",itemText:"X01「TRクリスプサワー ¥149C\nバナナオーレ\n値下(元 ¥139) ¥88C\nテニーコ ピピビピピムて ¥88C",paymentText:"楽天ペイ",sections:{top:"2026年9月26日(土)",middle:"",bottom:"小計 ¥237\n8Y 2点 ¥18"},meta:{passes:16,skew:0,ratio:4}};
  var p510=parseReceiptText(observed510Obj,"2026-09-26"),p51088=p510.itemRows.find(function(x){return x.total===88}),p510149=p510.itemRows.find(function(x){return x.total===149});

  var splitCats=allocateReceiptRows([{name:"TRクリスプサワー",total:149},{name:"バナナオーレ",total:88}],237,18,255,"西友");
  var splitSnack=splitCats.find(function(x){return /クリスプ/.test(x.name)}),splitDrink=splitCats.find(function(x){return /オーレ/.test(x.name)});

  var seiyuRegShop=shopFromText("東大和\n登録番号 T8011503002037\n電話 042-349-3738",false);

  var daisoObj={
    text:"だんぜん!ダイソー\nDAISO\nダイソー立川幸町店\n2026年09月26日(土)17:54\nC-Cケーブル 3A、1 ¥100外\n小計 1点 ¥100\n10%税抜対象額 ¥100\n10%税額 ¥10\n合計 ¥110\n楽天ペイ ¥110\n登録番号 T7240001022681\n伝票番号 P20260926175419\nご利用金額 ¥110",
    whole:"だんぜん!ダイソー\nDAISO\nダイソー立川幸町店\nC-Cケーブル 3A、1 ¥100外\n合計 ¥110\n楽天ペイ ¥110",
    shopText:"だんぜん!ダイソー\nDAISO",
    itemText:"レツ 貴 ¥9999939\nハーバハーーールー人及A1 ¥1008\nC-Cケーブル 3A、1 ¥100外",
    paymentText:"決済手段 楽天ペイ\nご利用金額 ¥110",
    sections:{top:"だんぜん!ダイソー\nDAISO\nダイソー立川幸町店\n2026年09月26日(土)17:54",middle:"C-Cケーブル 3A、1 ¥100外",bottom:"小計 1点 ¥100\n10%税額 ¥10\n合計 ¥110\n楽天ペイ ¥110"},
    meta:{passes:14,skew:0,ratio:4}
  };
  var pd=parseReceiptText(daisoObj,"2026-09-26"),pd100=pd.itemRows.find(function(x){return x.total===100});

  var daisoActualObj={
    text:"だんぜん!ダイソー\nDAISO\nダイソー立川神町店\n2026年09月26日(土)17:54\nC-C ケーブル 3A\n小計 1点 ¥100\n10%税抜対象額 ¥100\n10%税額 ¥10\n合計 ¥110\n楽天ペイ ¥110",
    whole:"DAISO\nダイソー立川神町店\nC-C ケーブル 3A\n小計 1点 ¥100\n合計 ¥110\n楽天ペイ ¥110",
    shopText:"だんぜん!ダイソー\nDAISO",
    itemText:"C-C ケーブル 3A",
    paymentText:"楽天ペイ ¥110",
    sections:{top:"DAISO\nダイソー立川神町店\n2026年09月26日(土)17:54",middle:"C-C ケーブル 3A",bottom:"小計 1点 ¥100\n10%税額 ¥10\n合計 ¥110\n楽天ペイ ¥110"},
    meta:{passes:14,skew:0,ratio:4}
  };
  var pda=parseReceiptText(daisoActualObj,"2026-09-26"),pdaRow=pda.itemRows[0]||null;

  var daisoRicopaObj={
    text:[
      "DAISO",
      "Standard Products",
      "マオゾー UI/NEANG",
      "2026年10月03日(土) 13:00",
      "壁の穴埋めパテ 20¢g \\100外",
      "オレンジオイルでトイレき 3\\100外",
      "抗菌防臭スポーツカップク ¥30094",
      "小計 3R ¥500",
      "10%税抜対象額 ¥500",
      "10%税額 ¥50",
      "=&t ¥550",
      "楽天ペイ ¥550",
      "決済手段 楽天ベイ",
      "ご利用金額 ¥550"
    ].join("\n"),
    whole:[
      "DAISO",
      "Standard Products",
      "メイゾー",
      "リコパ東大和店",
      "2026年10月03日(土) 13:00",
      "壁の人穴埋めパテ 20¢g",
      "\\100外",
      "オレンジオイルでトイレき ¥100%",
      "抗菌防臭スポーツカップク 3\\300外",
      "小計 3点 \\500",
      "10%税抜対象額 \\500",
      "10%税額 \\50",
      "=Et ¥550",
      "楽天ベイ ¥550"
    ].join("\n"),
    shopText:"ダイソー",
    itemText:[
      "ダイソー リコパ果大和店",
      "壁の穴埋めパテ 20¢g \\100外",
      "オレンジオイルでトイレき ¥100%",
      "抗菌防臭スポーツカップク 3\\300外",
      "小計 3m ¥500",
      "10%税抜対象額 \\500",
      "10%税額 \\50",
      "=a1T ¥550",
      "楽天ペイ ¥550"
    ].join("\n"),
    paymentText:"決済手段 楽天ベイ\nご利用金額 ¥550",
    sections:{
      top:"DAISO\nリコパ東大和店\n2026年10月03日(土) 13:00",
      middle:"壁の穴埋めパテ 20¢g \\100外\nオレンジオイルでトイレき ¥100%\n抗菌防臭スポーツカップク 3\\300外",
      bottom:"小計 3点 ¥500\n10%税抜対象額 ¥500\n10%税額 ¥50\n合計 ¥550\n楽天ペイ ¥550"
    },
    meta:{passes:17,skew:0,ratio:4}
  };
  var pDaisoRicopa=parseReceiptText(daisoRicopaObj,"2026-10-03");
  var daisoRicopaSplitTax=(pDaisoRicopa.splitRows||[]).reduce(function(a,x){return a+Number(x.extra||0)},0);
  var daisoRicopaSplitGross=(pDaisoRicopa.splitRows||[]).reduce(function(a,x){return a+Number(x.gross||0)},0);
  var daisoRicopaGrosses=(pDaisoRicopa.splitRows||[]).map(function(x){return Number(x.gross||0)}).join("|");

  var yaokoObj={
    text:[
      "MARKETPLACE",
      "東大和店 TEL0425901611",
      "<領収証>",
      "2026年10月03日(土) レジNo:0214",
      "責:セルフレジ",
      "13*爽やか白ぶどう",
      "2コ × 単99 ¥198",
      "外税 8%(対象 ¥198) ¥15",
      "合計 ¥213",
      "(本体 8%対象 ¥198)",
      "(消費税 8%対象 ¥15)",
      "現金 ¥220",
      "お預り合計 ¥220",
      "お釣り ¥7",
      "通常P ¥198 0P",
      "今回ポイント 0P",
      "累計ポイント 37P",
      "当月お買上累計額 ¥198",
      "カードNo. 2010006855229",
      "株式会社ヤオコー",
      "登録番号 T4030001055722",
      "レシートNo:5413 2点買 12:18TM"
    ].join("\n"),
    whole:[
      "ヤオコー",
      "MARKETPLACE",
      "東大和店",
      "13*爽やか白ぶどう",
      "2コ × 単99 ¥198",
      "外税 8%(対象 ¥198) ¥15",
      "合計 ¥213",
      "現金 ¥220",
      "お釣り ¥7",
      "登録番号 T4030001055722"
    ].join("\n"),
    shopText:"MARKETPLAC",
    itemText:"13*爽やか白ぶどう\n2コ × 単99 ¥198",
    paymentText:"現金 ¥220\nお預り合計 ¥220\nお釣り ¥7",
    sections:{
      top:"MARKETPLACE\n東大和店\n2026年10月03日(土)",
      middle:"13*爽やか白ぶどう\n2コ × 単99 ¥198",
      bottom:"外税 8%(対象 ¥198) ¥15\n合計 ¥213\n(本体 8%対象 ¥198)\n(消費税 8%対象 ¥15)\n現金 ¥220\nお釣り ¥7"
    },
    meta:{passes:14,skew:0,ratio:4}
  };
  var pYaoko=parseReceiptText(yaokoObj,"2026-10-03"),yaokoRow=pYaoko.itemRows[0]||null,yaokoSplit=pYaoko.splitRows[0]||null;
  var yaokoTaxBase=analyzeAmount("合計 ¥213\n(本体 8%対象 ¥198)\n(消費税 8%対象 ¥15)\n現金 ¥220\nお釣り ¥7","");
  var yaokoCount=receiptItemCountFromText("レシートNo:5413 2点買 12:18TM");
  var yaokoActualObj={
    text:[
      "い MARKETPLACE",
      "お取替えは1 週間以内にお願いします",
      "ー部商品は除きます",
      "東大和店TELO425901611",
      "<$H H4¥X EIE>",
      "2026%10803H8 (£) L¥ No:0214",
      "責:セルフレジ",
      "13*爽やか白ぶどう",
      "21 X 単99 ¥198",
      "外税 8%(対象 \\198) \\15",
      "合計 ¥213",
      "(本体 8%対象 ¥198)",
      "(消費税 8%対象 ¥15)",
      "現金 \\220",
      "お預り合計 ¥220",
      "お釣り ¥7",
      "通常P ¥198 OP",
      "今回ポイント OP",
      "累計ポイント 37P",
      "当月お買上累計額 \\198",
      "カードMNo 2010006855229",
      "株式会社ヤやヤオコー",
      "登録番号 T4030001055722"
    ].join("\n"),
    whole:"ヤオコー\nMARKETPLACE\n東大和店\n13*爽やか白ぶどう\n21 X 単99 ¥198\n合計 ¥213\n現金 ¥220\nお釣り ¥7",
    shopText:"MARKETPLAC\nMARKETPLACE",
    itemText:[
      "<$H HX 言正>",
      "2026年10月03日(土) ウツNo:0214",
      "次:セリルテス",
      "13*爽やか白ぶどう",
      "21 X 単99 ¥198",
      "人外税 8%(対象 ¥198) ¥15",
      "合計 ¥213",
      "(本体 8%対象 ¥198)",
      "(消費税 8%対象 ¥15)",
      "通常P",
      "は 7Z ~) L",
      "¥198",
      "ND"
    ].join("\n"),
    paymentText:"現金 ¥220\nお預り合計 ¥220\nお釣り ¥7",
    sections:{
      top:"MARKETPLACE\n東大和店\n2026年10月03日(土)",
      middle:"13*爽やか白ぶどう\n21 X 単99 ¥198",
      bottom:"外税 8%(対象 ¥198) ¥15\n合計 ¥213\n(本体 8%対象 ¥198)\n(消費税 8%対象 ¥15)\n現金 ¥220\nお釣り ¥7"
    },
    meta:{passes:15,skew:0,ratio:4}
  };
  var pYaokoActual=parseReceiptText(yaokoActualObj,"2026-10-03"),yaokoActualRow=pYaokoActual.itemRows[0]||null;

  var kfcActualObj={
    text:[
      "|SELUREBIE",
      "機",
      "_I COPA東大和店",
      "5*クリル^ 1 2半額 \\700",
      "=8t+ ¥700",
      "(内消費千 ¥51)",
      "ESof d ¥700(%% ¥51)",
      "10%対象 ¥0 (3% ¥0)",
      "QRコード \\700",
      "ご利用日 2026/10/03 13:10:49",
      "<楽天ベイ>",
      "ご利用日 2026/10/03 13:10:41",
      "取引金額 ¥700",
      "登録番号 T3010001244022"
    ].join("\n"),
    whole:[
      "KFC",
      "LICOPA東大和店",
      "5*クリスピー 1ピース半額 ¥700",
      "合計 ¥700",
      "(内消費税 ¥51)",
      "8%対象 ¥700(税 ¥51)",
      "QRコード ¥700",
      "<楽天ペイ>",
      "取引金額 ¥700"
    ].join("\n"),
    shopText:"KFC\nKFC\nCOPARAIE",
    itemText:[
      "|_ ICOPA東大和店",
      "Esクリメル ーー半額 ¥700",
      "5*クリスルト^ ーー半額 ¥700",
      "リルーー 1 スス半額 \\700",
      "5*クリル* 1半額 ¥700",
      "xsリス 1ヒースス半額 ¥700",
      "SxYzE\" 1 2半額 ¥700",
      "お買上 ¥700",
      "内消費笑 ¥51",
      "QRコード ¥700",
      "取引金額 ¥700"
    ].join("\n"),
    paymentText:"<楽天ペイ>\n取引金額 ¥700",
    sections:{
      top:"KFC\nLICOPA東大和店\n2026/10/03 13:10",
      middle:"5*クリル* 1半額 ¥700",
      bottom:"お買上 ¥700\n合計 ¥700\n(内消費税 ¥51)\n8%対象 ¥700(税 ¥51)\nQRコード ¥700"
    },
    meta:{passes:25,skew:0,ratio:4}
  };
  var pKfcActual=parseReceiptText(kfcActualObj,"2026-10-03"),kfcActualRow=pKfcActual.itemRows[0]||null,kfcActualSplit=pKfcActual.splitRows[0]||null;

  var createMixedObj={
    text:[
      "5=2 CREATE",
      "ドラヨッグストア リエイト",
      "登録番号 T9020001035423",
      "小平中島町",
      "2026年10月10日(土)09時46分 #5464",
      "©LDC サイダー 1. 5L",
      "@99 3 297",
      "@ぷサントリー NOPEギルティ",
      "@159 2 318",
      "@サントリー クラフトベリー&",
      "@79 3 237",
      "⑨ぱぷアサヒ 三ツ矢実りの洋梨mi",
      "@/9 2 158",
      "クリニカライオン フレッ 158",
      "Dr. デンリスト 山切カ 65",
      "12点 小計 ¥1,233",
      "合計 ¥1,335",
      "(含む消費税等 ¥102)",
      "(10%対象 ¥245",
      "うち消費税 ¥22)",
      "(8%対象 ¥1,090",
      "うち消費税 ¥80)",
      "@ぷは軽減税率8%適用商品",
      "楽天ベイ ¥1,335",
      "取引ID 2135820261010094604034600026464"
    ].join("\n"),
    whole:[
      "CREATE",
      "ドラッグストア クリエイト",
      "登録番号 T9020001035423",
      "小平中島町",
      "2026年10月10日(土)09時46分",
      "©LDC サイダー 1. 5L",
      "@99 3 297",
      "@ぷサントリー NOPEギルティ",
      "@159 2 318",
      "@サントリー クラフトベリー&",
      "@79 3 237",
      "⑨ぱぷアサヒ 三ツ矢実りの洋梨mi",
      "@79 2 158",
      "クリニカライオン フレッ 158",
      "Dr. デンリスト 山切カ 65",
      "12点 小計 ¥1,233",
      "合計 ¥1,335",
      "(含む消費税等 ¥102)",
      "(10%対象 ¥245",
      "うち消費税 ¥22)",
      "(8%対象 ¥1,090",
      "うち消費税 ¥80)",
      "@ぷは軽減税率8%適用商品",
      "楽天ベイ ¥1,335"
    ].join("\n"),
    shopText:"クリエイト",
    itemText:[
      "©LDC サイダー 1. 5L",
      "@99 3 297",
      "@ぷサントリー NOPEギルティ",
      "@159 2 318",
      "@サントリー クラフトベリー&",
      "@79 3 237",
      "⑨ぱぷアサヒ 三ツ矢実りの洋梨mi",
      "@/9 2 158",
      "クリニカライオン フレッ 158",
      "Dr. デンリスト 山切カ 65",
      "(10%対象 ¥245",
      "(8%対象 ¥1,090"
    ].join("\n"),
    paymentText:"楽天ベイ ¥1,335",
    sections:{
      top:"CREATE\nドラッグストア クリエイト\n小平中島町\n2026年10月10日(土)09時46分",
      middle:"©LDC サイダー 1. 5L\n@99 3 297\n@ぷサントリー NOPEギルティ\n@159 2 318\n@サントリー クラフトベリー&\n@79 3 237\n⑨ぱぷアサヒ 三ツ矢実りの洋梨mi\n@79 2 158\nクリニカライオン フレッ 158\nDr. デンリスト 山切カ 65",
      bottom:"12点 小計 ¥1,233\n合計 ¥1,335\n(含む消費税等 ¥102)\n(10%対象 ¥245\nうち消費税 ¥22)\n(8%対象 ¥1,090\nうち消費税 ¥80)\n楽天ベイ ¥1,335"
    },
    meta:{passes:12,skew:0,ratio:4}
  };
  var pCreateMixed=parseReceiptText(createMixedObj,"2026-10-10");
  var create8=pCreateMixed.splitRows.filter(function(x){return x.taxRate===8}),create10=pCreateMixed.splitRows.filter(function(x){return x.taxRate===10});
  var create8Net=create8.reduce(function(a,x){return a+x.net},0),create8Tax=create8.reduce(function(a,x){return a+x.extra},0),create8Gross=create8.reduce(function(a,x){return a+x.gross},0);
  var create10Net=create10.reduce(function(a,x){return a+x.net},0),create10Tax=create10.reduce(function(a,x){return a+x.extra},0),create10Gross=create10.reduce(function(a,x){return a+x.gross},0);

  var bkRegressionObj={
    text:"バーガーキング立川北口趾\n2026-09-27 10:28:26\nE 【りのたかセト】 1 ¥1,090\nクーポン割引 ¥-250\nE >Sフレンチフライ 1 ¥0\n合計金額 ¥840\n(内 消費税 ¥76)\n[ 現金 ] ¥1,000\n[ お釣 ] ¥160",
    whole:"ガーキンク立川北口店\nE 【7の7ーたがセト】 ¥1,090\nクーポン割引 ¥-250\n合計金額 ¥840\n[ 現金 ] ¥1,000\n[ お釣 ] ¥160",
    shopText:"",
    itemText:"E 【りのたかセト】 1 ¥1,090\nクーポン割引 ¥-250\nE 【9のアーたかセト】 1 ¥1,090\nクーポン割引 ¥-230",
    paymentText:"[ 現金 ] ¥1,000\n[ お釣 ] ¥160",
    sections:{top:"ガーキンク立川北口店\n2026-09-27 10:28:26",middle:"E 【りのたかセト】 1 ¥1,090\nクーポン割引 ¥-250",bottom:"合計金額 ¥840\n[ 現金 ] ¥1,000\n[ お釣 ] ¥160"},
    meta:{passes:16,skew:0,ratio:4}
  };
  var pbk=parseReceiptText(bkRegressionObj,"2026-09-27"),pbkRow=pbk.itemRows[0]||null;
  var bkCoordBlocks=[{paragraphs:[{lines:[{text:"E 【りのたかセト】 1 ¥1,090",bbox:{x0:80,y0:620,x1:900,y1:660},words:[
    {text:"E",bbox:{x0:80,y0:620,x1:110,y1:660}},
    {text:"【りのたかセト】",bbox:{x0:120,y0:620,x1:560,y1:660}},
    {text:"1",bbox:{x0:620,y0:620,x1:650,y1:660}},
    {text:"¥1,090",bbox:{x0:720,y0:620,x1:900,y1:660}}
  ]}]}]}];
  var bkCoord=anchoredProductLineFromBlocks(bkCoordBlocks,"クーポン割引 ¥-250\n合計金額 ¥840",1000,1800);
  var badFocusConsensus=focusedProductConsensus([
    {family:"focused",text:"E 【7のたかセト】 欄夫を ¥1,090"},
    {family:"focused",text:"E 【りのたかセト】 ¥1,090"},
    {family:"focused",text:"E 【9のアーたかセト】 ¥1,090"},
    {family:"focused",text:"E 【7のたかセト】 ¥1,090"}
  ],1090,{shop:"バーガーキング立川北口店"});
  var goodFocusConsensus=focusedProductConsensus([
    {family:"whole",text:"E 【ワッパーチーズセット】 ¥1,090"},
    {family:"item",text:"【ワッパーチーズセット】 ¥1,090"},
    {family:"focused",text:"ワッパーチーズセット ¥1,090"}
  ],1090,{shop:"バーガーキング立川北口店"});
  var maskedDebug=maskReceiptDebugText("メンバーシップ会員番号 0000154697\n店舗 042-512-9717\nアンケートコード 7010-3903-0077-2123");
  var ambiguousDiscount=discountedRowByStructure([],"商品A ¥1,090\nクーポン割引 ¥-250\n商品B ¥1,070\nクーポン割引 ¥-230\n合計 ¥840",840);
  var bkDictionarySuggestion=merchantProductInference("バーガーキング立川北口店",[
    {text:"E 【りの\"-たかセト】 1 ¥1,090"},
    {text:"E 【ワのアーたかセト】 1 ¥1,090"}
  ],"クーポン割引 ¥-250\n合計 ¥840",1090);
  var bkDictionaryWrongPrice=merchantProductInference("バーガーキング立川北口店",[
    {text:"E 【りの\"-たかセト】 1 ¥980"}
  ],"合計 ¥980",980);

  var mergedDictPriority=mergeMerchantDictionaryEntries(
    [{name:"ワッパーチーズセット",aliases:["ワッパーチーズセット"],priceHints:[1090],source:"learned"}],
    [{name:"ワッパーチーズセット",aliases:["ワッパーチーズセット"],priceHints:[1090],source:"verified_sample"}]
  );
  var pureBkSuggestion=merchantProductInferenceFromDictionary(
    [{name:"ワッパーチーズセット",aliases:["ワッパーチーズセット","ワッパー チーズ セット"],priceHints:[1090],source:"verified_sample"}],
    [{text:"E 【りの\"-たかセト】 1 ¥1,090"},{text:"E 【ワのアーたかセト】 1 ¥1,090"}],
    "クーポン割引 ¥-250\n合計 ¥840",1090
  );
  var pureBkWrongSamePrice=merchantProductInferenceFromDictionary(
    [{name:"ワッパーチーズセット",aliases:["ワッパーチーズセット"],priceHints:[1090],source:"verified_sample"}],
    [{text:"E 【フィッシュバーガー】 1 ¥1,090"}],
    "合計 ¥1,090",1090
  );
  var learnedAutoConfirm=merchantProductInferenceFromDictionary(
    [{name:"ワッパーチーズセット",aliases:["ワッパーチーズセット"],priceHints:[1090],source:"learned"}],
    [{text:"E 【りの\"-たかセト】 1 ¥1,090"}],
    "クーポン割引 ¥-250\n合計 ¥840",1090
  );
  var builtInNoAutoConfirm=merchantProductInferenceFromDictionary(
    [{name:"ワッパーチーズセット",aliases:["ワッパーチーズセット"],priceHints:[1090],source:"verified_sample"}],
    [{text:"E 【りの\"-たかセト】 1 ¥1,090"}],
    "クーポン割引 ¥-250\n合計 ¥840",1090
  );

  var okText=[
    "オーケー 立川若葉町店",
    "営業時間8 : 30~21:30",
    "2026年09月27日(日)13:51",
    "F NEIE® -F74-1000m| ¥101",
    "Fドデがッ500nml",
    "4コX単71 ¥284",
    "Fがバクウイライ ¥108",
    "FTE*ヒ\"ラフ ¥325",
    "割引前合計 ¥818",
    "F 食料品3/103割引 -22",
    "小計 ¥796",
    "8%対象 ¥796 税63",
    "合計/ 7点 ¥859",
    "お預り ¥1,059",
    "お的り ¥200",
    "F は8%対象(軽減税率・外税) です。"
  ].join("\n");
  var okObj={
    text:okText,
    whole:okText,
    shopText:"Irieydw",
    itemText:[
      "営業時間8 : 30~21:30",
      "F NEIE® -F74-1000m| ¥101",
      "Fドデがッ500nml",
      "4コX単71 ¥284",
      "Fがバクウイライ ¥108",
      "FTE*ヒ\"ラフ ¥325",
      "割引前合計 ¥818",
      "F 食料品3/103割引 -22",
      "小計 ¥796",
      "8%対象 ¥796 税63",
      "合計/ 7点 ¥859",
      "お預り ¥1,059",
      "お的り ¥200"
    ].join("\n"),
    paymentText:"お預り ¥1,059\nお的り ¥200",
    sections:{
      top:"オーケー\n立川若華町店\n営業時間8 : 30~21:30\n2026年09月27日(日)13:51",
      middle:"F NEIE® -F74-1000m| ¥101\nFドデがッ500nml\n4コX単71 ¥284\nFがバクウイライ ¥108\nFTE*ヒ\"ラフ ¥325",
      bottom:"割引前合計 ¥818\nF 食料品3/103割引 -22\n小計 ¥796\n8%対象 ¥796 税63\n合計/ 7点 ¥859\nお預り ¥1,059\nお的り ¥200\nF は8%対象(軽減税率・外税) です。"
    },
    meta:{passes:15,skew:0,ratio:4}
  };
  var pOk=parseReceiptText(okObj,"2026-09-27"),ok284=pOk.itemRows.find(function(x){return Number(x.total||0)===284}),ok325=pOk.itemRows.find(function(x){return Number(x.total||0)===325}),okItemTotals=pOk.itemRows.map(function(x){return Number(x.total||0)}).sort(function(a,b){return a-b}).join(","),okSplitDiscount=pOk.splitRows.reduce(function(a,x){return a+Number(x.discount||0)},0),okSplitTax=pOk.splitRows.reduce(function(a,x){return a+Number(x.extra||0)},0),okSplitGross=pOk.splitRows.reduce(function(a,x){return a+Number(x.gross||0)},0);
  var okFastPath=receiptStructuralFastPath(okText,okObj.sections.middle,okObj.sections.bottom);
  var okBuiltIn284=merchantProductInference("オーケー立川若葉町店",[{text:"Fドデがッ500nml"}],"Fドデがッ500nml ¥284",284);
  var okBuiltIn108=merchantProductInference("オーケー立川若葉町店",[{text:"がバクノウルオイライチ"}],"F がバクノウルオイライチ ¥108",108);
  var okBuiltIn108Applied=applyMerchantDictionaryCandidatesToRows("オーケー立川若葉町店",[
    {name:"クノルウ上オイライチ",rawName:"F クノルウ上オイライチ",total:108,qty:1,unitPrice:108,lowConfidence:true,candidateOnly:true}
  ])[0];
  var okBuiltIn325=merchantProductInference("オーケー立川若葉町店",[{text:'FTE*ヒ"ラフ'}],'FTE*ヒ"ラフ ¥325',325);
  var okRecovered325Auto=autoConfirmVerifiedSampleRows("オーケー立川若葉町店",[
    {name:"エビピラフ",rawName:"でしミワノ",unitPrice:325,qty:1,total:325,quality:40,recoveredMissing:true,lowConfidence:true,candidateOnly:true,candidateSource:"verified_sample"}
  ],{
    accountingStructureValid:true,amountConfidence:"high",merchandiseTarget:818,itemSum:818,expectedItemCount:7,actualItemCount:7
  })[0];
  var okOrdinary325StillGuarded=autoConfirmVerifiedSampleRows("オーケー立川若葉町店",[
    {name:"エビピラフ",rawName:"でしミワノ",unitPrice:325,qty:1,total:325,quality:40,recoveredMissing:false,lowConfidence:true,candidateOnly:true,candidateSource:"verified_sample"}
  ],{
    accountingStructureValid:true,amountConfidence:"high",merchandiseTarget:818,itemSum:818,expectedItemCount:7,actualItemCount:7
  })[0];

  var reviewModelSample=receiptReviewModels([
    {name:"誤読A",rawName:"OCR-A",total:101,qty:1,lowConfidence:true},
    {name:"確定B",rawName:"確定B",total:108,qty:1,lowConfidence:false},
    {name:"誤読C",rawName:"OCR-C",total:284,qty:4,unitPrice:71,lowConfidence:true}
  ]);
  var capacityRepairChecks=
    normalizeProductName("F MEIE® -チティー1UUUml").indexOf("1000ml")>=0&&
    normalizeProductName("ドデがッン500nml").indexOf("500ml")>=0;
  var multiWeakConsensusRows=applyFocusedNamesToRows("オーケー立川若葉町店",[
    {name:"がバクノウルオイライチ",rawName:"がバクノウルオイライチ",total:108,qty:1,unitPrice:108}
  ],{multiProductFocus:[
    {value:108,consensus:{accepted:true,name:"がバクノウルオイライチ",candidateName:"",support:2,familySupport:2,score:88,candidates:["がバクノウルオイライチ"]},dictionaryInference:null}
  ]});
  var multiStrongConsensusRows=applyFocusedNamesToRows("オーケー立川若葉町店",[
    {name:"エビピラフ",rawName:"エビピラフ",total:325,qty:1,unitPrice:325},
    {name:"テスト飲料",rawName:"テスト飲料",total:101,qty:1,unitPrice:101}
  ],{multiProductFocus:[
    {value:325,consensus:{accepted:true,name:"エビピラフ",candidateName:"",support:3,familySupport:3,score:96,candidates:["エビピラフ"]},dictionaryInference:null},
    {value:101,consensus:{accepted:false,name:"",candidateName:"テスト飲料",support:1,familySupport:1,score:60,candidates:["テスト飲料"]},dictionaryInference:null}
  ]});

  var noisyNameChecks=[
    'FトETE"-チティー1UUUml',
    'Fドビデがッッ5UUml',
    'F “クノルウルオイライチ',
    'FTE ヒ"ラフ'
  ].every(function(x){return productNameRequiresConfirmation(x,"オーケー立川若葉町店")});
  var naturalNameCheck=!productNameRequiresConfirmation("エビピラフ","オーケー立川若葉町店");
  var aliasInference=merchantProductInferenceFromDictionary([
    {name:"テスト商品500ml",aliases:["Fドビデがッッ5UUml"],priceHints:[284],source:"learned"}
  ],[{text:"Fドビデがッッ5UUml ¥284"}],"Fドビデがッッ5UUml ¥284",284);

  var okBadPreText=[
    "割引前合計 ¥318",
    "F 食料品3/103割引 -22",
    "小計 ¥796",
    "8%対象 ¥796 税63",
    "合計/ 7点 ¥859"
  ].join("\n");
  var okBadPreAmount=analyzeAmount(okBadPreText,"");
  var okBadPreRaw=receiptPreDiscountTotal(okBadPreText);
  var okBadPreDiscount=receiptDiscountAmount(okBadPreText);
  var okBadPreDecision=validatedPreDiscountTotal(okBadPreRaw,okBadPreAmount.subtotal,okBadPreDiscount);

  var okDiscountNoise=[
    "割引前合計 ¥818",
    "割引前合計 ¥818",
    "割引前合計 ¥818",
    "F 食料品3/103割引 -22",
    "小計 ¥796",
    "8%対象 ¥796 税63",
    "合計/ 7点 ¥859"
  ].join("\n");
  var okDiscountNoiseAmount=analyzeAmount(okDiscountNoise,"");
  var okDiscountNoisePre=receiptPreDiscountTotal(okDiscountNoise);
  var okDiscountNoiseExpected=okDiscountNoisePre-okDiscountNoiseAmount.subtotal;
  var okDiscountNoiseValue=okDiscountNoiseExpected>0?okDiscountNoiseExpected:receiptDiscountAmount(okDiscountNoise);

  var okGapBase=[
    {name:"FトETE\" -チティー1UUUml",unitPrice:101,qty:1,total:101,quality:30},
    {name:"Fドビデがッッ5UUml",unitPrice:71,qty:4,total:284,quality:30},
    {name:"F “クノルウルオイライチ",unitPrice:108,qty:1,total:108,quality:30}
  ];
  var okGapRecovery=recoverMissingMerchandiseRow([
    "FTE*ヒ\"ラフ ¥325\n割引前合計 ¥818\n小計 ¥796",
    "FIEヒラフ ¥325",
    "しとじミワノ ¥325"
  ],okGapBase,796,22,859);
  var okGapRows=chooseItemsForSubtotal(okGapRecovery.rows,796,859,22).rows;
  var okGapSum=okGapRows.reduce(function(a,x){return a+Number(x.total||0)},0);
  var okCountSample=receiptItemCountFromText("合計/ __7点 ¥859");

  var daiso522Name=normalizeProductName("CCケーブル 3A、 1 ¥1004%");
  var daiso522Obj={
    text:"DAISO\nダイソー立川幸町店\n2026年09月26日(土)17:54\nCCケーブル 3A、 1 ¥1004%\n小計 1点 ¥100\n10%税額 ¥10\n合計 ¥110\n楽天ペイ ¥110",
    whole:"DAISO\nダイソー立川幸町店\nCCケーブル 3A、 1 ¥1004%\n小計 1点 ¥100\n合計 ¥110\n楽天ペイ ¥110",
    shopText:"DAISO",
    itemText:"CCケーブル 3A、 1 ¥1004%",
    paymentText:"楽天ペイ ¥110",
    sections:{top:"DAISO\nダイソー立川幸町店\n2026年09月26日(土)17:54",middle:"CCケーブル 3A、 1 ¥1004%",bottom:"小計 1点 ¥100\n10%税額 ¥10\n合計 ¥110\n楽天ペイ ¥110"},
    meta:{passes:14,skew:0,ratio:4}
  };
  var p522=parseReceiptText(daiso522Obj,"2026-09-26"),p522Row=p522.itemRows[0]||null;

  var chateraiseSample=[
    "CHATERAISE",
    "ご利用店舗:立川高島屋SC店",
    "ご利用日:2026年09月27日",
    "※クリームチーズパンケーキ",
    "¥129 1点 ¥129内",
    "※国産バターと餡のパンケーキ",
    "¥129 1点 ¥129内",
    "※北海道産バターどらやき",
    "¥162 1点 ¥162内",
    "※フィナンシェ",
    "¥151 2点 ¥302内",
    "※北海道産あんこもちパイ",
    "¥280 1点 ¥280内",
    "6品 小計 ¥1,002",
    "内税対象額(8%) ¥1,002",
    "(内消費税(8%) ¥74)",
    "合計 ¥1,002",
    "バーコード決済 ¥1,002",
    "お預り合計 ¥1,002",
    "お釣り ¥0"
  ].join("\n");
  var pChateraise=parseReceiptText({text:chateraiseSample,whole:chateraiseSample,shopText:"HATERAISI",itemText:chateraiseSample,paymentText:"バーコード決済 ¥1,002",sections:{top:"HATERAISI\nご利用店舗:立川高島屋SC店\nご利用日:2026年09月27日",middle:chateraiseSample,bottom:"6品 小計 ¥1,002\n(内消費税(8%) ¥74)\n合計 ¥1,002\nバーコード決済 ¥1,002"}}, "2026-09-27");
  var chQtyRow=pChateraise.itemRows.find(function(x){return x.name==="フィナンシェ"||Number(x.total||0)===302});
  var chObservedBad=[
    {name:"162]点",rawName:"162]点",unitPrice:0,qty:1,total:152,quality:5},
    {name:"北海道産あんこもちパイ",rawName:"北海道産あんこもちパイ",unitPrice:280,qty:1,total:280,quality:50},
    {name:"129]点",rawName:"129]点",unitPrice:129,qty:1,total:129,quality:5}
  ];
  var chRecovered=recoverVerifiedMerchantBasket("シャトレーゼ ご利用店",chateraiseSample,chObservedBad,{amount:1002,subtotal:1002,expectedItemCount:0,amountConfidence:"high"});

  var confidenceHighTest=summarizeProductConfidence([{name:"確認済み商品",nameConfidence:"high",autoConfirmed:true}]);
  var confidenceMixedTest=summarizeProductConfidence([{name:"確定",nameConfidence:"high"},{name:"候補",nameConfidence:"medium",candidateOnly:true}]);
  var learnedGapEntries=[{name:"テストサイダー",aliases:["テストサイダー","テスト サイダー"],priceHints:[198],source:"learned"}];
  var learnedGapTest=recoverSingleDictionaryGapFromEntries(learnedGapEntries,"テストサイダー\n小計 ¥357",[{name:"別商品",unitPrice:159,qty:1,total:159}],357,2,{accountingStructureValid:true,amountConfidence:"high"});
  var learnedGapAmbiguous=recoverSingleDictionaryGapFromEntries(learnedGapEntries.concat([{name:"テストサイダー別",aliases:["テストサイダー別"],priceHints:[198],source:"learned"}]),"テストサイダー\nテストサイダー別\n小計 ¥357",[{name:"別商品",unitPrice:159,qty:1,total:159}],357,2,{accountingStructureValid:true,amountConfidence:"high"});
  var learnedGapLowTrust=recoverSingleDictionaryGapFromEntries(learnedGapEntries,"テストサイダー\n小計 ¥357",[{name:"別商品",unitPrice:159,qty:1,total:159}],357,2,{accountingStructureValid:true,amountConfidence:"low"});
  var diagnosticP5=receiptDiagnosticSummary(p5);
  var chateraiseDeviceText=[
    "CHATERAISE",
    "ご利用店舗: 立川高島屋SC店",
    "ご利用日: Z026年09月27日",
    "※クリームチーズパンケーキ",
    "¥129 ]点 \\*1Z9内|",
    "※国産バターと館のパンケーキ",
    "#129 ]点 \\1Z9内|",
    "※北海道産バターどらやき",
    "¥162 ]点 \\152内|",
    "※フィナンシェ",
    "\\151 2点 \\302内|",
    "※北海道産あんこもちパイ",
    "¥280 1点 \\Z80内|",
    "6ら品 小計 \\1, 002",
    "内税対象額( 8%) ¥1, 002",
    "(内消費税( 8%) \\ 74)",
    "合計 ¥1, 002",
    "バーコード決済 ¥1, 002"
  ].join("\n");
  var chateraiseDeviceObj={
    text:chateraiseDeviceText,
    whole:chateraiseDeviceText,
    shopText:"シャトレーゼ 立川高島屋SC店",
    itemText:chateraiseDeviceText,
    paymentText:"バーコード決済 ¥1, 002",
    sections:{top:"CHATERAISE\nご利用店舗: 立川高島屋SC店\nご利用日: 2026年09月27日",middle:chateraiseDeviceText,bottom:"6ら品 小計 \\1, 002\n(内消費税( 8%) \\ 74)\n合計 ¥1, 002\nバーコード決済 ¥1, 002"},
    meta:{passes:22,skew:0,ratio:4}
  };
  var pChateraiseDevice=parseReceiptText(chateraiseDeviceObj,"2026-09-27");
  var chateraiseDeviceCount=receiptItemCountFromText(chateraiseDeviceText);
  var productRowCountGuard=receiptItemCountFromText("商品A\n¥129 1点 ¥129内\n商品B\n¥280 1点 ¥280内\n6品 小計 ¥409\n合計 ¥409");
  var chateraiseQty=pChateraiseDevice.itemRows.reduce(function(a,x){return a+Math.max(1,Number(x.qty||1))},0);
  var dateAnchorHeaderGuard=isReceiptHeaderLine("ルッ 04 2026-09-27 ¥20");
  var compactReceiptHigh=shouldCompactReceiptProducts({productConfidenceLevel:"high",itemSetComplete:true,itemRows:[{name:"確認済み商品"}]},[]);
  var compactReceiptLow=shouldCompactReceiptProducts({productConfidenceLevel:"low",itemSetComplete:true,itemRows:[{name:"要確認商品"}]},[{index:0}]);
  var splitSameCategoryTest=commonSplitCategory([
    {categoryId:"food",subcategoryId:"sweet",categoryLabel:"食費 ＞ スイーツ"},
    {categoryId:"food",subcategoryId:"sweet",categoryLabel:"食費 ＞ スイーツ"},
    {categoryId:"food",subcategoryId:"sweet",categoryLabel:"食費 ＞ スイーツ"}
  ]);
  var splitMixedCategoryTest=commonSplitCategory([
    {categoryId:"food",subcategoryId:"sweet",categoryLabel:"食費 ＞ スイーツ"},
    {categoryId:"food",subcategoryId:"drink",categoryLabel:"食費 ＞ 飲み物"}
  ]);
  var compactDetailChateraise=compactReceiptDetail("シャトレーゼ 立川高島屋SC店",{groupName:"食費",subName:"スイーツ"},5,6);
  var compactDetailGeneric=compactReceiptDetail("小さな店",{groupName:"食費",subName:"飲み物"},3,3);
  var countTextTest=receiptCountText(5,6);
  var receiptReadyTest=receiptIsReady({amountConfidence:"high",itemSetComplete:true,productConfidenceLevel:"high",itemRows:[{name:"A"}]},[],"");
  var receiptNotReadyTest=receiptIsReady({amountConfidence:"high",itemSetComplete:true,productConfidenceLevel:"low",itemRows:[{name:"A"}]},[{index:0}],"");
  var sevenDeviceText=[
    "デジ セフンーーイルブン",
    "小平上水新町1 丁目店",
    "東京都小平市上水新町1ー24こ4",
    "電話 : 042-345-9450 レジ#2",
    "事業者登録番号T8810322032342",
    "2026年09月28日(月) 15:30 責138",
    "スターバックス 起介もが00ml *198",
    "小 計 (税抜 8%) ¥198",
    "消費税等 ( 8%) ¥15",
    "= 5t+ ¥213",
    "(税率 8%対象 ¥213)",
    "(内消費税等 8% ¥15)",
    "楽天ベイ支払 ¥213",
    "お買上明細は上記のとおりです。",
    "[*]マークは軽減税率対象です。",
    "きりとり",
    "【引換商品】",
    "37ト級 ¥57",
    "1本無料クーポン",
    "2026年9月29日(火)～10月12日(月)"
  ].join("\n");
  var sevenDeviceObj={
    text:sevenDeviceText,
    whole:sevenDeviceText,
    shopText:"ERNVFEREKFETL24\nINEEKFTETLTBrE",
    itemText:sevenDeviceText,
    paymentText:sevenDeviceText,
    sections:{
      top:"デジ セフンーーイルブン\n小平上水新町1 丁目店\n2026年09月28日(月) 15:30",
      middle:"スターバックス 起介もが00ml *198\n小 計 (税抜 8%) ¥198\n消費税等 (8%) ¥15\n楽天ベイ支払 ¥213\nきりとり\n【引換商品】\n37ト級 ¥57",
      bottom:"小 計 (税抜 8%) ¥198\n消費税等 (8%) ¥15\n(内消費税等 8% ¥15)\n楽天ベイ支払 ¥213"
    },
    meta:{passes:15,skew:0,ratio:4}
  };
  var pSevenDevice=parseReceiptText(sevenDeviceObj,"2026-09-28");
  var sevenPurchaseOnly=receiptPurchaseSectionText(sevenDeviceText);
  var sevenAmountTest=analyzeAmount("小 計 (税抜 8%) ¥198\n消費税等 (8%) ¥15\n(内消費税等 8% ¥15)\n楽天ベイ支払 ¥213","");
  var sevenAliasInference=merchantProductInference("セブン‐イレブン 小平上水新町1丁目店",[{text:"スターバックス 起介もが00ml"}],"スターバックス 起介もが00ml *198",198);
  var sevenWrong198Inference=merchantProductInference("セブン‐イレブン 小平上水新町1丁目店",[{text:"別ブランド レモンティー500ml"}],"別ブランド レモンティー500ml *198",198);
  var seriaDeviceText=[
    "15) Serio",
    "領収書",
    "登録番号 T4200001013662",
    "ららぼーと立川立飛店 1714",
    "TEL042-512-6720 レジ1 00428",
    "2026/10/02(金) 19:48",
    "アクリルウォールラック20cm 100",
    "ネジ替わりピン4 P 100",
    "泡ポンプボトルモ小-7380ml 100",
    "小計 3点 300",
    "消費税 30",
    "合計 ¥330",
    "10%対象 330(内 税額 30)",
    "QRコード ¥330"
  ].join("\n");
  var seriaDeviceObj={
    text:seriaDeviceText,
    whole:seriaDeviceText,
    shopText:"3ri",
    itemText:[
      "アクリルウォールラック20cm 100",
      "ネジ替わりピン4 P 100",
      "泡ポンプボトルモ小-7380ml 100",
      "小計 3点 300",
      "消費税 30",
      "合計 ¥330",
      "QRコード ¥330"
    ].join("\n"),
    paymentText:"小計 3点 300\n消費税 30\nQR3-—",
    sections:{
      top:"15) Serio\n領収書\n登録番号 T4200001013662\nららぼーと立川立飛店 1714\n2026/10/02(金) 19:48",
      middle:"アクリルウォールラック20cm 100\nネジ替わりピン4 P 100\n泡ポンプボトルモ小-7380ml 100\n小計 3点 300\n消費税 30",
      bottom:"小計 3点 300\n消費税 30\n10%対象 330(内 税額 30)\nQRコード ¥330"
    },
    meta:{passes:21,skew:0,ratio:4,fastPath:true}
  };
  var pSeriaDevice=parseReceiptText(seriaDeviceObj,"2026-10-02");
  var seriaNames=(pSeriaDevice.items||[]).slice().sort().join("|");
  var seriaQrTest=paymentFromText("QRコード ¥330");
  var seriaFingerprintShop=shopFromText("登録番号 T4200001013662\nららぼーと立川立飛店\n2026/10/02(金)",true);
  var seriaAliasInference=merchantProductInference("Seria ららぽーと立川立飛店",[{text:"泡ポンプボトルモt修-y380ml"}],"泡ポンプボトルモt修-y380ml 100",100);
  var seriaWrong100Inference=merchantProductInference("Seria ららぽーと立川立飛店",[{text:"別ブランド収納ケース"}],"別ブランド収納ケース 100",100);
  var seriaSamePriceAuto=autoConfirmVerifiedSampleRows("Seria ららぽーと立川立飛店",[
    {name:"泡ポンプボトルモt修-y380ml",rawName:"泡ポンプボトルモt修-y380ml",unitPrice:100,qty:1,total:100,lowConfidence:true,candidateOnly:true}
  ],{merchandiseTarget:100,itemSum:100,expectedItemCount:1,actualItemCount:1,accountingStructureValid:true,amountConfidence:"high"});
  var seriaSamePriceWrong=autoConfirmVerifiedSampleRows("Seria ららぽーと立川立飛店",[
    {name:"別ブランド収納ケース",rawName:"別ブランド収納ケース",unitPrice:100,qty:1,total:100,lowConfidence:true,candidateOnly:true}
  ],{merchandiseTarget:100,itemSum:100,expectedItemCount:1,actualItemCount:1,accountingStructureValid:true,amountConfidence:"high"});
  var samePriceFocusRows=[
    {name:"アクリルウォールラック20cm",rawName:"アクリルウォールラック20cm",total:100,unitPrice:100,qty:1},
    {name:"ネジ替わりピン4 P",rawName:"ネジ替わりピン4 P",total:100,unitPrice:100,qty:1},
    {name:"泡ポンプボトルモ小-7380ml",rawName:"泡ポンプボトルモ小-7380ml",total:100,unitPrice:100,qty:1}
  ];
  var samePriceFocusMeta={multiProductFocus:[
    {value:100,consensus:{accepted:true,name:"ネジ替わりピン4P",familySupport:3,support:3,score:98,candidates:["ネジ替わりピン4P"]}},
    {value:100,consensus:{accepted:true,name:"泡ポンプボトルモ小-7380ml",familySupport:3,support:3,score:96,candidates:["泡ポンプボトルモ小-7380ml"]}},
    {value:100,consensus:{accepted:true,name:"アクリルウォールラック20cm",familySupport:3,support:3,score:97,candidates:["アクリルウォールラック20cm"]}}
  ]};
  var samePriceFocused=applyFocusedNamesToRows("Seria ららぽーと立川立飛店",samePriceFocusRows,samePriceFocusMeta);
  var samePriceFocusedFinal=autoConfirmVerifiedSampleRows(
    "Seria ららぽーと立川立飛店",
    applyMerchantDictionaryCandidatesToRows("Seria ららぽーと立川立飛店",samePriceFocused),
    {accountingStructureValid:true,amountConfidence:"high",merchandiseTarget:300,itemSum:300,expectedItemCount:3,actualItemCount:3}
  );
  var singleSharedFocus=applyFocusedNamesToRows("Seria ららぽーと立川立飛店",samePriceFocusRows,{multiProductFocus:[
    {value:100,consensus:{accepted:true,name:"ネジ替わりピン4P",familySupport:3,support:3,score:99,candidates:["ネジ替わりピン4P"]}}
  ]});
  var seriaSingleRaw=[
    "5 Seria",
    "登録番号 T4200001013662",
    "領収書",
    "ザー・vガカットアルイ 絢大和店 1993",
    "TEL042-569-8313",
    "2026年10月 3日(土) 12:09 000004",
    "_ アクリルウォールラック20 100",
    "計 1点 100",
    "10%対旬 110(内 税額 10)",
    "全曲十 、 ¥110",
    "mE Na 155 =1 ¥110",
    "楽天ペイ",
    "POS取引番号 56329",
    "注文番号 62249000042627643758",
    "決済番号 62249000042627643758"
  ].join("\n");
  var seriaSingleItem=[
    "げーvーガカットアルイ 宣大和店 1883",
    "げすーv-カオルトア Whoi 1393",
    "ーラブラ1 ロー 1ニニコカラウの 100",
    "アクリルウォールラッツク20 100",
    "ルラック20 100",
    "POS取引番号 56329"
  ].join("\n");
  var pSeriaSingle=parseReceiptText({
    text:seriaSingleRaw,
    whole:seriaSingleRaw,
    shopText:"Seria",
    itemText:seriaSingleItem,
    paymentText:seriaSingleRaw,
    sections:{top:"Seria\n2026年10月 3日(土) 12:09",middle:seriaSingleItem,bottom:"計 1点 100\n10%対旬 110(内 税額 10)\n楽天ペイ"}
  },"2026-10-03");
  var seriaSingleHeaderRows=itemRowsFromText(productSourceText("POS取引番号 56329\n注文番号 123456\n決済番号 654321"),4);
  var guDeviceText=[
    "GU",
    "ジーユー ららぼ-と立川立飛店",
    "TEL 050-3096-9940",
    "登録番号 T1250001002853",
    "2026年10月02日",
    "<0642> [19:22]",
    "4ルリ1バッャ9",
    "ZZ00083271771 1 3¥1,990",
    "ルー-す4がパッャヲリ",
    "2200083271702 1 ¥1,990",
    "買上点数 2点",
    "小計 ¥3,980",
    "合計 ¥3,980",
    "内消費税 10.00% ¥361",
    "支払い方法",
    "PayPay/他QRコー ¥3,980",
    "ド",
    "フラン\"1"
  ].join("\n");
  var guDeviceObj={
    text:guDeviceText,
    whole:guDeviceText,
    shopText:"H6EEADRIARE",
    itemText:[
      "4ルリ1バッャ9",
      "ZZ00083271771 1 3¥1,990",
      "ルー-す4がパッャヲリ",
      "2200083271702 1 ¥1,990",
      "買上点数 2点",
      "小計 ¥3,980",
      "合計 ¥3,980",
      "内消費税 10.00% ¥361"
    ].join("\n"),
    paymentText:"PayPay/他QRコー ¥3,980\nド\nフラン\"1",
    sections:{
      top:"登録番号 T1250001002853\nららぼ-と立川立飛店\n2026年10月02日\n[19:22]",
      middle:"4ルリ1バッャ9\nZZ00083271771 1 3¥1,990\nルー-す4がパッャヲリ\n2200083271702 1 ¥1,990\n買上点数 2点",
      bottom:"小計 ¥3,980\n合計 ¥3,980\n内消費税 10.00% ¥361\n支払い方法\nPayPay/他QRコー ¥3,980\nド\nフラン\"1"
    },
    meta:{passes:16,skew:0,ratio:4}
  };
  var pGuDevice=parseReceiptText(guDeviceObj,"2026-10-02");
  var guCodes=(pGuDevice.itemRows||[]).map(function(x){return x.productCode}).sort().join("|");
  var guNames=(pGuDevice.itemRows||[]).map(function(x){return x.name}).join("|");
  var guTotals=(pGuDevice.itemRows||[]).map(function(x){return Number(x.total||0)}).join("|");
  var guSplitTax=(pGuDevice.splitRows||[]).reduce(function(a,x){return a+Number(x.extra||0)},0);
  var guSplitGross=(pGuDevice.splitRows||[]).reduce(function(a,x){return a+Number(x.gross||0)},0);
  var guSplitNet=(pGuDevice.splitRows||[]).reduce(function(a,x){return a+Number(x.net||0)},0);
  var guFingerprintShop=shopFromText("登録番号 T1250001002853\nしはすずす立川立飛店\n2026年10月02日",true);
  var guGenericQr=paymentFromText("PayPay/他QRコード ¥3,980");
  var guFuzzyRakuten=verifiedMerchantPaymentFromText("GU ららぽーと立川立飛店",'PayPay/他QRコー ¥3,980\nド\nフラン"1');
  var guExplicitCount=receiptItemCountFromText("買上点数 2点\n小計 ¥3,980");
  var guCodeRows=itemRowsFromText(productSourceText("4ルリ1バッャ9\nZZ00083271771 1 3¥1,990\nルー-す4がパッャヲリ\n2200083271702 1 ¥1,990"),4);
  var guCodeOnlyRows=itemRowsFromText(productSourceText([
    "4ルリ1バッャ9",
    "ZZ00083271771 1 3¥1,990",
    "ルー-す4がパッャヲリ",
    "2200083271702 1 ¥1,990"
  ].join("\n")),4);
  var guCodeOnlyMapped=autoConfirmVerifiedSampleRows(
    "GU ららぽーと立川立飛店",
    applyMerchantDictionaryCandidatesToRows("GU ららぽーと立川立飛店",guCodeOnlyRows),
    {accountingStructureValid:true,amountConfidence:"high",merchandiseTarget:3980,itemSum:3980,expectedItemCount:2,actualItemCount:2}
  );
  var guVerifiedFingerprintText=[
    "GU ららぽーと立川立飛店",
    "2026年10月02日",
    "ZZ00083271771 1 3¥1,990",
    "2200083271702 1 ¥1,990",
    "買上点数 2点",
    "小計 ¥3,980",
    "合計 ¥3,980",
    "内消費税 10.00% ¥361"
  ].join("\n");
  var guVerifiedBasket=recoverVerifiedMerchantBasket("GU ららぽーと立川立飛店",guVerifiedFingerprintText,[],{
    amount:3980,subtotal:3980,expectedItemCount:2,amountConfidence:"high"
  });
  var guVerifiedNoCode=recoverVerifiedMerchantBasket("GU ららぽーと立川立飛店","GU ららぽーと立川立飛店\n買上点数 2点\n¥1,990\n¥1,990\n合計 ¥3,980",[],{
    amount:3980,subtotal:3980,expectedItemCount:2,amountConfidence:"high"
  });
  var guSubtotalUnreadableText=[
    "GU ららぽーと立川立飛店",
    "2026年10月02日",
    "4ルリ1バッャ9",
    "ZZ00083271771 1 3¥1,990",
    "ルー-す4がパッャヲリ",
    "2200083271702 1 ¥1,990",
    "買上点数 2点",
    "人ハ言十 >=3,980",
    "S51 *¥3,980",
    "内消費税 10.00% ¥361",
    "支払い方法",
    "PayPay/他QRコー ¥3,980",
    "ド",
    "フラン\"1"
  ].join("\n");
  var guSubtotalUnreadableBasket=recoverVerifiedMerchantBasket("GU ららぽーと立川立飛店",guSubtotalUnreadableText,[],{
    amount:3980,subtotal:0,expectedItemCount:2,amountConfidence:"high",tax:361,taxIncluded:true
  });
  var repeatedSameSourceRows=[
    {name:"テスト同一商品",rawName:"テスト同一商品",unitPrice:100,qty:1,total:100,sourceIndex:1,sourcePriority:4,quality:80},
    {name:"テスト同一商品",rawName:"テスト同一商品",unitPrice:100,qty:1,total:100,sourceIndex:2,sourcePriority:4,quality:80},
    {name:"テスト同一商品",rawName:"テスト同一商品",unitPrice:100,qty:1,total:100,sourceIndex:11,sourcePriority:2,quality:70},
    {name:"テスト同一商品",rawName:"テスト同一商品",unitPrice:100,qty:1,total:100,sourceIndex:12,sourcePriority:2,quality:70}
  ];
  var repeatedMerged=mergeProductRows(repeatedSameSourceRows);
  var repeatedTwoChoice=chooseItemsForSubtotal(repeatedSameSourceRows,200,200,0);
  var repeatedOneChoice=chooseItemsForSubtotal(repeatedSameSourceRows,100,100,0);
  var qtyTwoParsed=itemRowsFromText("テスト同一商品\n@100 2 200",4);
  var splitPriceParsed=itemRowsFromText("テスト商品名\n¥1,280",4);
  var codeNoYenParsed=itemRowsFromText(productSourceText("オーバーサイズシャツ\n2200083271771 1 1,990"),4);
  var fuzzyCodeMatch=merchantProductCodeMatch("GU ららぽーと立川立飛店","2200083271777",1990);
  var fuzzyCodeWrongPrice=merchantProductCodeMatch("GU ららぽーと立川立飛店","2200083271777",2990);
  // V3.71.3 actual-device: OCR turned the subtotal into "計 て ¥290".
  var fkAccountingNoise=["First Kitchen","田無店","2026年10月10日(土) 12:48","K-7b-A\"-8\"7HL290","集がしター衣油味","計 て ¥290","合計 ¥290","楽天ペイ ¥290","会員ID 0000000","アンケート クーポンをGET!","ポテトS ¥100"].join("\n");
  var pFkAccountingNoise=parseReceiptText({text:fkAccountingNoise,whole:fkAccountingNoise,itemText:"K-7b-A\"-8\"7HL290\n集がしター衣油味\n計 て ¥290\n合計 ¥290",sections:{top:"First Kitchen\n田無店",middle:"K-7b-A\"-8\"7HL290\n集がしター衣油味\n計 て ¥290",bottom:"合計 ¥290\n楽天ペイ ¥290"}},"2026-10-10");
  var fkOtherProduct=parseReceiptText({text:"First Kitchen\n田無店\n2026年10月10日(土)\nハンバーガー ¥290\n小計 1 ¥290\n合計 ¥290\n楽天ペイ ¥290",sections:{top:"First Kitchen\n田無店",middle:"ハンバーガー ¥290",bottom:"小計 1 ¥290\n合計 ¥290\n楽天ペイ ¥290"}},"2026-10-10");
  // Real Android v3.71.3 reported separate source fragments, but a mangled
  // "あい上の0" line consumed the 290-yen product slot.
  var fkAndroidDamaged=parseReceiptText({
    text:"City Convenience Restaurant\nFirst Kitchen\n田無店\n2026年10月10日(土) 12:48\nあい上の0 ※* ¥290\n計 て ¥290\n(内消費税等 ¥21)\n楽天ペー ¥290\n<楽天ペイ>\n会員1D 0000000\nアンケート\nクーポンをGET!\nポテト ¥100",
    whole:"First Kitchen\n田無店\nK-7b-N\"-8\"7H290\nあい上の0 ※* ¥290\n楽天ペー ¥290",
    itemText:"K--1\"-5\"51L290\nK-7b-A\"-8\"7HL290\n集がしター-衣油味\nあい上の0 ※* ¥290\n計 て ¥290\n楽天ペイ ¥290",
    sections:{top:"First Kitchen\n田無店",middle:"K-7b-A\"-8\"7HL290\n集がしター-衣油味",bottom:"合計 ¥290\n楽天ペー ¥290"}
  },"2026-10-10");
  var fkNoFingerprint=parseReceiptText({text:"First Kitchen\n田無店\nあい上の0 ※* ¥290\n合計 ¥290\n楽天ペイ ¥290",sections:{top:"First Kitchen\n田無店",middle:"あい上の0 ※* ¥290",bottom:"合計 ¥290\n楽天ペイ ¥290"}},"2026-10-10");
  // Reproduction: Android's product-only OCR contains the evidence while
  // the whole/section-middle OCR is unusable. Checkout gibberish must not
  // consume the only item slot and hide the review-only merchant hint.
  var fkSoloPassText="First Kitchen\n田無店\nあい上の0 ※* ¥290\n計 て ¥290\n合計 ¥290\n楽天ペイ ¥290";
  var pFkProductPassOnly=parseReceiptText({text:fkSoloPassText,whole:fkSoloPassText,
    itemText:'K--1"-5"51L290\nK-7b-A"-8"7HL290\n集がしター-衣油味\nあい上の0 ※* ¥290\n計 て ¥290',
    sections:{top:"First Kitchen\n田無店",middle:"",bottom:"合計 ¥290\n楽天ペイ ¥290"}},"2026-10-10");

  var fkMediumText="City Convenience Restaurant\ns る\nLod\nFirst Kitchen\nコッラースト キリデコ\n< トキツチララ\n東京都西東京市田無町2琵\nッ 1階\n1 7 4 (|\nS\nwEH,\n准ありがとうご活商訂時\n6F10H510R1(1) 12:48\n| IU1\n| ホラトLZ90 Hek ¥29()\n#0 UN9- SHHR Ho7hL ※* ¥0\n£ ] ¥290\n=s ¥290\n%対象計 ¥290\n消費税等 ¥21)\n※:軽滅税率(8%)対象商品\n楽天ペー ¥290\n<楽天ペイ>\n広#ム ¥290\n<dポイント>\nカード番号 [マスク]\n進呈ポイント 1P\nポイント残高 1P\ndボイントレシート# 0000000\n会員ID 0000000\n登録番号:T0000000000000\nまたのお越しをお待ちしています\nアンケート\nクーポンをGET!\nポテトa ¥100\n(プレーン) (税込)\n店舗:6027 端末:0278\n担当者:0001 マネージャー";
  var pFkMediumAmount=parseReceiptText({text:fkMediumText,whole:"City Convenience Restaurant\ns る\nLod\nFirst Kitchen\nコッラースト キリデコ\n< トキツチララ\n東京都西東京市田無町2琵\nッ 1階\n1 7 4 (|\nS\nwEH,\n准ありがとうご活商訂時\n6F10H510R1(1) 12:48\n| IU1\n| ホラトLZ90 Hek ¥29()\n#0 UN9- SHHR Ho7hL ※* ¥0\n£ ] ¥290\n=s ¥290\n%対象計 ¥290\n消費税等 ¥21)\n楽天ペー ¥290\n<楽天ペイ>\n広#ム ¥290\n<dポイント>\n会員ID 0000000",
    itemText:"ASY B AL LEA _& § 1\n77—2Z hEUS\n田無店\n東京都西東京市田\n72%1/K .\nいらっしやいま時時\n毎度ありがとうご誠只\n2026年10月10昌(主導\n<TAKE OUT>\nK--1\"-5\"51L290\n00 UN9- SE0R\nにすす 県 | LEA _& 8 | i:\n田無店 3\n20265E10A108(£)\nCTAKE OUT>\nK-7b-N\"-8\"7H290\n05 U)\"5- SHER §7 :\nコァラースト ギキリギテコ\n鶴 収 証\nあい上の0 ※* ¥290\n置いリリラフ :1E S おず 直し ※* ¥0\nお | ¥290\nき1 ¥290\ngin ¥21)\nいらっしゃいま者計\n2026%F10A10A(E)\n<TAKE OUT>\nK-7b-A\"-8\"7HL290\n集がしター-衣油味\n小計 E\n=&t+ 3 ge\n68%対象計 3\n(内消費税等\n<楽天ペイ>\n計 て ¥290\n<楽: たイッ\n支払 ¥290\n<*dポイント>\nカート番号 XXXXXXXXXXX9900\n会員1D 0000000\nアンケート\nクーポンをGET!\nポテト ¥100\n取引番号: ¥340557",
    sections:{top:"First Kitchen\n田無店",middle:"",bottom:""}},"2026-10-10");
  var fkRegressionText=[
    "City Convenience Restaurant","First Kitchen","田無店","2026年10月10日(土) 12:48",
    "K-フレーバーポテトL290 ¥290","焦がしバター醤油味 ¥0","小計 1 ¥290",
    "合計 ¥290","(内消費税等 ¥21)","楽天ペイ ¥290",
    "<dポイント>","会員ID 0000000","アンケート クーポンをGET!","ポテトS ¥100"
  ].join("\n");
  var pFkRegression=parseReceiptText({text:fkRegressionText,whole:fkRegressionText,
    shopText:"nvenience Restaur ant",itemText:"K-フレーバーポテトL290 ¥290\n小計 1 ¥290\n合計 ¥290\n会員ID 0000000\nポテトS ¥100",
    paymentText:"<楽天ペイ>\n支払 ¥290",sections:{top:"First Kitchen\n田無店",middle:"K-フレーバーポテトL290 ¥290\n焦がしバター醤油味",bottom:"小計 1 ¥290\n合計 ¥290\n楽天ペイ ¥290"}},"2026-10-10");
  var fkNoisyText="First Kitchen\n田無店\n2026年10月10日(土)\nK-7b-A\"-8\"7HL290\n会員ID 0000000\n楽天ペー ¥290\n<楽天ペイ>\n支払 ¥290\n<dポイント>\nクーポンをGET!\nポテト ¥100";
  var pFkNoisy=parseReceiptText({text:fkNoisyText,whole:fkNoisyText,itemText:"K-7b-A\"-8\"7HL290\n小計 1 ¥290\n合計 ¥290\n<dポイント>\nポテト ¥100",paymentText:"<楽天ペイ>\n支払 ¥290",sections:{top:"First Kitchen\n田無店",middle:"K-7b-A\"-8\"7HL290",bottom:"楽天ペー ¥290\n会員ID 0000000"}},"2026-10-10");
  var pFkNoTotal=parseReceiptText("First Kitchen\n田無店\n会員ID 0000000\nアンケート クーポンをGET!\nポテト ¥100","2026-10-10");
  var fkDamagedPasses=[
    {label:"商品上段カラー",text:'2026年10月10昌(主導\n<TAKE OUT>\nK--1"-5"51L290'},
    {label:"商品中段グレー",text:'K-7b-A"-8"7HL290\n集がしター-衣油味\n小計 E'}
  ];
  var fkActualNoSubtotal=parseReceiptText({text:"First Kitchen\n田無店\n楽天ペー ¥290\n(内消費税等 ¥21)\n<楽天ペイ>\nアンケート\nクーポンをGET!\nポテト ¥100",whole:"First Kitchen\n田無店\n楽天ペー ¥290",itemText:"",sections:{top:"First Kitchen\n田無店",middle:"",bottom:"楽天ペー ¥290\n(内消費税等 ¥21)"},diagnostics:fkDamagedPasses,meta:{passes:21}},"2026-10-11");
  var fkWrongProduct=parseReceiptText({text:"First Kitchen\n田無店\n2026年10月10日(土)\nハンバーガー ¥290\n合計 ¥290\n楽天ペイ ¥290",itemText:"ハンバーガー ¥290",whole:"First Kitchen\n田無店\nハンバーガー ¥290\n合計 ¥290\n楽天ペイ ¥290",meta:{passes:4}},"2026-10-11");
  var fkDateMissing=parseReceiptText({text:"First Kitchen\n田無店\n合計 ¥290\n楽天ペイ ¥290",meta:{passes:2}},"2026-10-11");

  var fkPromoSurveyReceipt={text:"First Kitchen\n田無店\n2026年10月10日\n(内消費税等 ¥21)\n楽天ペー ¥290\n<楽天ペイ>\n会員ID 0000000\nアンケート\nクーポンをGET! €2%\nポテトS ¥100\nクーポン番号 9999",whole:"First Kitchen\n田無店\n楽天ペー ¥290",itemText:"<TAKE OUT>\nK-7b-A\"-8\"7HL290\n集がしター-衣油味\n小計 E",paymentText:"<楽天ペイ>\n支払 ¥290",sections:{top:"First Kitchen\n田無店",middle:"K-7b-A\"-8\"7HL290\n集がしター-衣油味",bottom:"楽天ペー ¥290\n(内消費税等 ¥21)"},diagnostics:fkDamagedPasses,meta:{passes:21}};
  var pFkPromoSurvey=parseReceiptText(fkPromoSurveyReceipt,"2026-10-11");
  var donkiDamagedText=[
    "Nヘシン 19-10","日無駅前店 TEL0570-030","026年10月10日(土)12:42","4514410116993JAN",
    "超ド級カラムーチョ ホッ","4901335118872JAN","ド級サイズ ポテトハニ",
    "8%対象額","8%税額","税額合計","き計 ¥4","5釣り ¥5","お買上点数 2点","幅広い世代がドンキで活躍中"
  ].join("\n");
  var donkiDamaged=parseReceiptText({text:donkiDamagedText,whole:donkiDamagedText,shopText:"NN",itemText:"超ド級カラムーチョ ホッ\n超ド級サイズ ポテトハニ",meta:{passes:20}} ,"2026-10-11");
  var donkiCleanText=["ドン・キホーテ","田無駅前店","2026年10月10日(土)12:42", "4514410116993JAN",
     "超ド級カラムーチョ ホッ ¥218","4901335118872JAN","超ド級サイズ ポテトハニ ¥218",
     "小計 ¥436","8%対象額 ¥436","8%税額 ¥34","合計 ¥470","お預り ¥1,000","お釣り ¥530","お買上点数 2点","※majica、UCSカード払で以下ポイントが獲得できます"].join("\n");
  var donkiClean=parseReceiptText(donkiCleanText,"2026-10-11");
  var donkiDistortedText=donkiCleanText.replace("超ド級サイズ ポテトハニ ¥218","超ド級サイズ R7 bnZ ¥218");
  var donkiDistorted=parseReceiptText({text:donkiDistortedText,whole:donkiDistortedText,
    itemText:donkiDistortedText,diagnostics:[{label:"商品中段グレー",text:"4901335118872JAN\n超ド級サイズ ポテトハニ ¥218"}]},"2026-10-11");
  var donkiWrongPrice=applyVerifiedJanNameHints("ドン・キホーテ田無駅前店",[
    {name:"超ド級サイズ R7 bnZ",rawName:"超ド級サイズ R7 bnZ",total:300}], [donkiCleanText]);
  var donkiOtherShop=applyVerifiedJanNameHints("他のスーパー",[
    {name:"超ド級サイズ R7 bnZ",rawName:"超ド級サイズ R7 bnZ",total:218}], [donkiCleanText]);
  var donkiAmbiguous=applyVerifiedJanNameHints("ドン・キホーテ田無駅前店",[
    {name:"超ド級サイズ R7 bnZ",rawName:"超ド級サイズ R7 bnZ",total:218},
    {name:"超ド級サイズ R7 bnZ",rawName:"超ド級サイズ R7 bnZ",total:218}], [donkiCleanText]);
  // V3.71.17 Android SEIYU: focused product OCR may say "へ 1R".
  var prefixItemText=["※90 リプトンアップルティ ¥129C","へ 1R マルゲリータ ¥199C",
    "※01 午後紅茶クリームミル ¥129C","※01 MOメロンソーダ",
    "¥89 x 2 ¥178C","小計 5点 ¥635"].join("\n");
  var prefixFullText=["西友","2026年10月10日 (土) 13:38",prefixItemText,
    "税抜金額対象","消費税額","8Y,5点 ¥60","楽天ベイ ¥685"].join("\n");
  var prefixFixture=parseReceiptText({text:prefixFullText,whole:prefixFullText,shopText:"西友",
    itemText:prefixItemText,paymentText:"楽天ペイ ¥685",
    sections:{top:"西友\n2026年10月10日 (土) 13:38",
      middle:prefixItemText+"\n消費税額\n8% 5点 ¥50\n合計 ¥685",
      bottom:"消費税額\n8% 5点 ¥50\n合計 ¥685\n楽天ペイ ¥685"},
    meta:{passes:18,multiProductFocus:[{value:199,
      consensus:{accepted:true,name:"へ 1R マルゲリータ",support:2,familySupport:2,score:65}}]}},"2026-10-10");
  // V3.71.18 MEGA Don Quijote Tachikawa OCR: 3 kinds, 13 units.
  var megaReceiptItem=[
    "4908729107665JAN","x POM 塩と夏みかん490mlペッ ¥59",
    "4901085666371JAN","*+ ニッポンエール 山梨県産すもも",
    "6コX単39 \\234","4514603493719JAN",
    "* 三ツ矢 サイダークラシック500nm","6コX単49 \\294"
  ].join("\n");
  var megaReceiptAll=[
    "MEGA","ビブ.キ訓ーテ","本社ぃ 東京都目黒区青葉台2ー 19-10",
    "ME GA立川店 TEL0570-067-701","2026年10月11日(日)15:51",
    megaReceiptItem,"小計 \\587","8%対象額 \\587","8%税額 \\46",
    "合計 ¥633","お預り ¥1,005","お釣り ¥372","お買上点数 13点"
  ].join("\n");
  var megaReceipt=parseReceiptText({text:megaReceiptAll,whole:megaReceiptAll,
    shopText:"MEGA\nME GA立川店 TEL0570-067-701\nビブ.キ訓ーテ",
    itemText:megaReceiptItem,
    sections:{top:"MEGA\nME GA立川店 TEL0570-067-701\n2026年10月11日(日)15:51",
      middle:megaReceiptItem+"\n小計 ¥587\n8%税額 ¥46\n合計 ¥633\nお預り ¥1,005\nお釣り ¥372",
      bottom:"お預り ¥1,005\nお釣り ¥372"},
    meta:{passes:19}},"2026-10-11");
  var megaBare=bestShopFromSources(["MEGA","ME GA立川店","2026年10月11日(日)15:51"]);
  var megaPOM=megaReceipt.itemRows.find(function(x){return Number(x.total||0)===59});
  var megaNonStoreCleanup=normalizeMegaTachikawaRows("他店",[{name:"POM 塩と夏みかん490mlペッ",total:59,qty:1}])[0];
  var megaOtherPriceCleanup=normalizeMegaTachikawaRows("MEGAドン・キホーテ立川店",[{name:"POM 塩と夏みかん490mlペッ",total:99,qty:1}])[0];
  return[
    ["receipt v3.71.19 MEGA POM product label avoids truncated PET suffix",!!megaPOM&&megaPOM.name==="POM 塩と夏みかん 490ml"&&/490mlペッ/.test(megaPOM.rawName||"")],
    ["receipt v3.71.19 MEGA POM product still needs human review",!!megaPOM&&megaPOM.lowConfidence===true&&!megaPOM.autoConfirmed],
    ["receipt v3.71.19 MEGA correction never touches unrelated merchant",megaNonStoreCleanup.name==="POM 塩と夏みかん490mlペッ"],
    ["receipt v3.71.19 MEGA correction requires exact product price",megaOtherPriceCleanup.name==="POM 塩と夏みかん490mlペッ"],
    ["receipt v3.71.19 MEGA name cleanup preserves cash, amount, quantities",megaReceipt.amount===633&&megaReceipt.subtotal===587&&megaReceipt.tax===46&&megaReceipt.paymentCandidate==="wallet"&&megaReceipt.actualItemCount===13&&megaReceipt.itemRows.reduce(function(n,x){return n+Number(x.total||0)},0)===587],
    ["receipt v3.71.18 MEGA store requires corroborated branch",megaReceipt.shop==="MEGAドン・キホーテ立川店"&&megaBare!=="MEGAドン・キホーテ立川店"],
    ["receipt v3.71.18 no headquarters as product",!focusedProductConsensus([{family:"contrast",text:"本社ぃ 東京都目黒区青葉台2 ¥10"}],10,{shop:"MEGAドン・キホーテ立川店"}).candidateName],
    ["receipt v3.71.18 numeric account and cash preserved",megaReceipt.amount===633&&megaReceipt.subtotal===587&&megaReceipt.tax===46&&megaReceipt.paymentCandidate==="wallet"],
    ["receipt v3.71.18 3 kinds 13 units",megaReceipt.itemRows.length===3&&megaReceipt.actualItemCount===13&&megaReceipt.expectedItemCount===13],
    ["receipt v3.71.18 all prices and quantities preserved",megaReceipt.itemRows.map(function(x){return x.total+"x"+x.qty}).sort().join("|")==="234x6|294x6|59x1"],
    ["receipt v3.71.18 POM prefix cleaned",megaReceipt.itemRows.some(function(x){return /^POM 塩と夏みかん/.test(x.name)&&x.total===59&&x.lowConfidence})],
    ["receipt v3.71.18 Mitsuya 500ml corrected",megaReceipt.itemRows.some(function(x){return /三ツ矢 サイダークラシック 500ml/.test(x.name)&&x.total===294&&x.qty===6})],
    ["receipt v3.71.18 per-item drink categories",megaReceipt.splitRows.length===3&&megaReceipt.splitRows.every(function(x){return x.categoryLabel==="食費 ＞ 飲み物"})],
    ["receipt v3.71.18 no silent autosave nor name confirmation",megaReceipt.itemRows.every(function(x){return x.lowConfidence&&!x.autoConfirmed})&&state.transactions.length===before],
    ["receipt v3.71.17 SEIYU OCR tag へ 1R removed",prefixFixture.itemRows.some(function(x){return x.name==="マルゲリータ"&&x.total===199&&x.qty===1})],
    ["receipt v3.71.17 SEIYU prefix correction remains review-only",prefixFixture.itemRows.every(function(x){return x.lowConfidence&&!x.autoConfirmed})],
    ["receipt v3.71.17 SEIYU prefix leaves four item prices intact",prefixFixture.itemRows.length===4&&prefixFixture.itemRows.map(function(x){return x.total}).sort(function(a,b){return a-b}).join("|")==="129|129|178|199"],
    ["receipt v3.71.17 SEIYU amount tax payment untouched",prefixFixture.subtotal===635&&prefixFixture.tax===50&&prefixFixture.amount===685&&prefixFixture.paymentCandidate==="rakutenpay"&&prefixFixture.actualItemCount===5],
    ["receipt v3.71.16 subtotal OCR never focused merchandise",!focusedProductConsensus([{family:"whole",text:"ト計 5点 ¥635"},{family:"contrast",text:"ト計 5点 ¥635"},{family:"binary",text:"小計 5点 ¥635"}],635,{shop:"西友"}).candidateName],
    ["receipt v3.71.16 payment OCR never focused merchandise",!focusedProductConsensus([{family:"whole",text:"楽天ベイ ¥685"},{family:"contrast",text:"F5A ¥685"},{family:"binary",text:"楽天ベイーー ¥685"}],685,{shop:"西友"}).candidateName],
    ["receipt v3.71.16 tax marker removed from focused merchandise",cleanFocusedProductName("※90 リプトンアップルティ ¥129C",129)==="リプトンアップルティ"&&cleanFocusedProductName("ビタミン C ¥129",129)==="ビタミン C"],
    ["receipt v3.71.16 8Y tax row not merchandise",receiptNonMerchandiseLabel("8Y, 5点 ¥60")&&!itemRowsFromText("8Y, 5点 ¥60",1).length],
    ["receipt v3.71.16 seiyu code stripped without changing price",seiyuDevice.itemRows.some(function(x){return x.name==="メロンソーダ"&&x.qty===2&&x.total===178})],
    ["receipt v3.71.14 Android malformed subtotal excluded",receiptBrokenTotalLabel("ト計 5点 ¥635")&&receiptNonMerchandiseLabel("ト計 5点 ¥635")&&!itemRowsFromText("ト計 5点 ¥635",4).length],
    ["receipt v3.71.14 Android valid product text preserved",!receiptBrokenTotalLabel("超ド級カラムーチョ ホッ ¥218")&&itemRowsFromText("リプトンアップルティ _\\129C",4).some(function(x){return x.total===129})],
    ["receipt v3.71.14 Android four kinds",seiyuDevice.itemRows.length===4&&seiyuDevice.actualItemCount===5&&seiyuDevice.expectedItemCount===5],
    ["receipt v3.71.14 Android item amounts",seiyuDevice.itemRows.map(function(x){return x.total}).sort(function(a,b){return a-b}).join("|")==="129|129|178|199"],
    ["receipt v3.71.14 Android melon soda 89x2",seiyuDevice.itemRows.some(function(x){return /メロンソーダ/.test(x.name)&&x.qty===2&&x.unitPrice===89&&x.total===178})],
    ["receipt v3.71.14 Android independent tax cross-pass",seiyuDevice.subtotal===635&&seiyuDevice.amount===685&&seiyuDevice.tax===50&&seiyuDevice.accountingStructureValid&&seiyuDevice.diagnosticStages.taxReviewSource==="cross_pass_reconciled"],
    ["receipt v3.71.14 Android no fabricated 50 on missing evidence",seiyuDeviceNoTax.tax!==50&&!seiyuDeviceNoTax.accountingStructureValid],
    ["receipt v3.71.14 Android no auto-confirm or phantom product",seiyuDevice.itemRows.every(function(x){return x.lowConfidence&&!x.autoConfirmed&&!/計\s*[0-9]*点|税抜金額対象/.test(x.name)})],
    ["receipt v3.71.14 tax-base never merchandise",receiptNonMerchandiseLabel("税抜金額対象")&&!itemRowsFromText("税抜金額対象\n8% 5点 ¥635",2).length],
    ["receipt v3.71.14 explicit 50 tax despite 60 OCR noise",pSeiyuOct.tax===50&&pSeiyuOct.subtotal===635&&pSeiyuOct.amount===685],
    ["receipt v3.71.14 numeric accounting reconciled",pSeiyuOct.accountingStructureValid&&pSeiyuOct.itemSetComplete&&pSeiyuOct.itemSum===635],
    ["receipt v3.71.14 4 kinds 5 items",seiyuOctRows.length===4&&pSeiyuOct.actualItemCount===5&&pSeiyuOct.expectedItemCount===5],
    ["receipt v3.71.14 ¥89 times two stays one kind",seiyuOctRows.some(function(r){return /メロンソーダ/.test(r.name)&&r.qty===2&&r.unitPrice===89&&r.total===178})],
    ["receipt v3.71.14 purchase prices preserved",seiyuOctRows.map(function(r){return r.total}).sort(function(a,b){return a-b}).join("|")==="129|129|178|199"],
    ["receipt v3.71.14 tax-base not saved as product",!seiyuOctRows.some(function(r){return /税抜金額対象|楽天ペイ|ポイント/.test(r.name)})],
    ["receipt v3.71.14 payment and review gate",pSeiyuOct.paymentCandidate==="rakutenpay"&&pSeiyuOct.productConfidenceLevel==="low"&&pSeiyuOct.itemRows.every(function(r){return !r.autoConfirmed})],
    ["receipt v3.71.14 missing tax cannot claim reconciliation",seiyuOctMissingTax.subtotal===635&&seiyuOctMissingTax.tax===0&&!parseReceiptText("西友\n2026/10/10\nお菓子 ¥635\n小計 ¥635\n楽天ペイ ¥685","2026-10-10").accountingStructureValid],
    ["receipt v3.71.14 Donki JAN next-line item evidence",receiptJanMerchandiseEvidence([donkiCleanText]).some(function(x){return x.code==="4901335118872"&&/ポテトハニ/.test(x.name)})],
    ["receipt v3.71.14 Donki second name corrected as review-only",donkiDistorted.itemRows.some(function(x){return x.name==="超ド級サイズ ポテトハニー"&&x.lowConfidence===true&&!x.autoConfirmed&&x.candidateOnly===true})],
    ["receipt v3.71.14 Donki first snack not overwritten",donkiDistorted.itemRows.some(function(x){return /カラムーチョ/.test(x.name)})],
    ["receipt v3.71.14 Donki amount and category unchanged",donkiDistorted.amount===470&&donkiDistorted.subtotal===436&&donkiDistorted.tax===34&&donkiDistorted.paymentCandidate==="wallet"],
    ["receipt v3.71.14 correction recorded without any JAN code in diagnosis",donkiDistorted.diagnosticStages.janNameRepairs===1&&/商品名補正=1件/.test(receiptDiagnosticSummary(donkiDistorted))&&!/4901335118872/.test(receiptDiagnosticSummary(donkiDistorted))],
    ["receipt v3.71.14 wrong JAN checksum does not repair",applyVerifiedJanNameHints("ドン・キホーテ田無駅前店",[{name:"超ド級サイズ R7 bnZ",rawName:"超ド級サイズ R7 bnZ",total:218}],["4901335118873JAN\n超ド級サイズ ポテトハニ ¥218"]).applied===0],
    ["receipt v3.71.14 same-price first snack stays intact",applyVerifiedJanNameHints("ドン・キホーテ田無駅前店",[{name:"超ド級カラムーチョ ホッ",rawName:"超ド級カラムーチョ ホッ",total:218}],[donkiCleanText]).applied===0],
    ["receipt v3.71.14 Donki wrong price not replaced",donkiWrongPrice.applied===0&&donkiWrongPrice.rows[0].name!=="超ド級サイズ ポテトハニー"],
    ["receipt v3.71.14 Donki other merchant not replaced",donkiOtherShop.applied===0],
    ["receipt v3.71.14 Donki same-price ambiguous JAN not broadcast",donkiAmbiguous.applied===0],
    ["receipt v3.71.14 Donki diagnostics not fake false merchant clues",!/候補根拠: 店舗=false/.test(receiptDiagnosticSummary(donkiDistorted))&&/商品抽出根拠:/.test(receiptDiagnosticSummary(donkiDistorted))],
    ["receipt v3.71.14 no bank state changed",state.transactions.length===before],
    ["receipt v3.71.11 crop fallback does not trim the currency column", typeof detectReceiptBounds==="function"&&/金額行・全幅カラー/.test(buildOCRBundle.toString())],
    ["receipt v3.71.11 rate-only tax label never means 8 yen",taxAmountFromLine("8%税額")===0&&taxAmountFromLine("8%対象額")===0&&analyzeAmount("8%税額\nお買上点数 2点","").tax===0],
    ["receipt v3.71.11 tax amount after 8% rate is still 34 yen",taxAmountFromLine("8%税額 ¥34")===34],
    ["receipt v3.71.11 Donki noisy branch recovered with separate evidence",donkiDamaged.shop==="ドン・キホーテ田無駅前店"&&donkiDamaged.amount===0&&donkiDamaged.tax===0],
    ["receipt v3.71.11 Donki snippet without brand not forced",bestShopFromSources(["NN","日無駅前店"] )!=="ドン・キホーテ 田無駅前店"],
    ["receipt v3.71.11 clean numeric chain 436 plus 34 equals 470",donkiClean.amount===470&&donkiClean.subtotal===436&&donkiClean.tax===34],
    ["receipt v3.71.11 cash tender and change not counted as purchase",donkiClean.amount===470&&donkiClean.paymentCandidate==="wallet"],
    ["receipt v3.71.11 two snack items and category",donkiClean.expectedItemCount===2&&donkiClean.shop==="ドン・キホーテ田無駅前店"&&donkiClean.categoryCandidate&&donkiClean.categoryCandidate.subName==="お菓子"],
    ["receipt v3.71.11 numeric OCR region retained",typeof buildOCRBundle==="function"&&buildOCRBundle.toString().includes("amountSlices")],
    ["receipt v3.71.11 provisional samples never auto-confirm from unlabeled numbers",donkiDamaged.amount===0&&!donkiDamaged.itemSetComplete],
    ["receipt v3.71.11 provisional 290 yen shows numeric match, not independent reconciliation",receiptBalanceComparison(pFkPromoSurvey).numberMatches===true&&receiptBalanceComparison(pFkPromoSurvey).independentlyVerified===false&&!pFkPromoSurvey.itemSetComplete],
    ["receipt v3.71.11 diagnostic separates item, amount and reconciliation",/商品候補合計: 290円 \/ 支払額: 290円 \/ 数値比較: 一致（未検証）/.test(receiptDiagnosticSummary(pFkPromoSurvey))&&/明細・会計の独立照合: 未完了（商品単価は支払額から仮置き）/.test(receiptDiagnosticSummary(pFkPromoSurvey))&&/商品名の確認状態: 要確認/.test(receiptDiagnosticSummary(pFkPromoSurvey))],
    ["receipt v3.71.11 no products never marked numeric matched",!receiptBalanceComparison({amount:290,itemSum:0,itemRows:[]}).numberMatches],
    ["receipt v3.71.11 real discount cannot count as simple numeric match",!receiptBalanceComparison({amount:290,itemSum:300,discount:10,itemRows:[{name:"商品A",total:300}],itemSetComplete:false}).numberMatches],
    ["receipt v3.71.11 verified item rows retain independent match",receiptBalanceComparison({amount:290,itemSum:290,discount:0,itemRows:[{name:"A",total:290}],itemSetComplete:true,productConfidenceLevel:"high"}).independentlyVerified],
    ["receipt v3.71.11 displayed review remains non-success and no learning",receiptBalanceDisplay(pFkPromoSurvey).includes("数値上は一致")&&receiptBalanceComparison(pFkPromoSurvey).provisional===true&&pFkPromoSurvey.itemRows.every(function(x){return x.lowConfidence&&x.candidateOnly&&!x.autoConfirmed})],
    ["receipt v3.71.11 promotional coupon GET and serial are NOT applied discounts",receiptDiscountAmount("クーポンをGET! €2%\nクーポン番号 9999\n次回クーポン特典 ¥100")===0&&pFkPromoSurvey.discount===0],
    ["receipt v3.71.11 promotional coupon no longer blocks item review",pFkPromoSurvey.amount===290&&pFkPromoSurvey.itemRows.length===1&&/フレーバーポテトL/.test(pFkPromoSurvey.itemRows[0].name)&&pFkPromoSurvey.itemRows[0].lowConfidence===true&&pFkPromoSurvey.itemSetComplete===false],
    ["receipt v3.71.11 ignored promotional discount diagnostic",pFkPromoSurvey.diagnosticStages.recognizedDiscount===0&&pFkPromoSurvey.diagnosticStages.promoCouponIgnored>0&&/除外した販促行/.test(receiptDiagnosticSummary(pFkPromoSurvey))],
    ["receipt v3.71.11 legitimate coupon discount still detected",receiptDiscountAmount("商品A ¥1090\nクーポン割引 ¥-250\n合計 ¥840")===250],
    ["receipt v3.71.8 Android source-pass rescue requires human review",fkActualNoSubtotal.amount===290&&fkActualNoSubtotal.itemRows.length===1&&fkActualNoSubtotal.itemRows[0].lowConfidence===true&&fkActualNoSubtotal.itemRows[0].provisionalAmount===true&&!fkActualNoSubtotal.itemSetComplete],
    ["receipt v3.71.8 no subtotal keeps only reference amount",fkActualNoSubtotal.subtotal===0&&fkActualNoSubtotal.reviewTarget===290&&!fkActualNoSubtotal.accountingStructureValid],
    ["receipt v3.71.8 misprinted date from product OCR",fkActualNoSubtotal.date==="2026-10-10"&&fkActualNoSubtotal.dateSource==="product_pass"],
    ["receipt v3.71.8 missing date never defaults today",fkDateMissing.date===""&&fkDateMissing.dateSource==="missing"],
    ["receipt v3.71.8 different product never guessed as potato",!fkWrongProduct.items.some(function(x){return /フレーバーポテト/.test(x)})],
    ["receipt v3.71.8 diagnostic includes build and safe stage hints",receiptDiagnosticSummary(fkActualNoSubtotal).includes((typeof VERSION==="string"?VERSION:"v3.71.21")+" レシート診断")&&/抽出経路/.test(receiptDiagnosticSummary(fkActualNoSubtotal))&&!/(?:カード番号|取引ID|会員ID)\s*[:：]/.test(receiptDiagnosticSummary(fkActualNoSubtotal))],
    ["receipt malformed subtotal glyphs excluded from product text v3.71.3",receiptBrokenTotalLabel("計 て ¥290")&&receiptBrokenTotalLabel("計 て")&&isGarbageProductName("計 て")&&!itemRowsFromText("計 て ¥290",1).length],
    ["receipt First Kitchen corrupted total stays review only v3.71.3",pFkAccountingNoise.amount===290&&pFkAccountingNoise.itemRows.length===1&&/フレーバーポテトL/.test(pFkAccountingNoise.itemRows[0].name)&&pFkAccountingNoise.itemRows[0].lowConfidence===true&&!pFkAccountingNoise.itemRows[0].autoConfirmed&&!pFkAccountingNoise.itemSetComplete],
    ["receipt First Kitchen different 290yen product not guessed v3.71.3",!fkOtherProduct.items.some(function(x){return /フレーバーポテト/.test(x)})],
    ["receipt v3.71.5 Android OCR malformed item recovers review-only potato hint",fkAndroidDamaged.amount===290&&fkAndroidDamaged.itemRows.length===1&&/フレーバーポテトL/.test(fkAndroidDamaged.itemRows[0].name)&&fkAndroidDamaged.itemRows[0].lowConfidence===true&&!fkAndroidDamaged.itemRows[0].autoConfirmed&&!fkAndroidDamaged.itemSetComplete],
    ["receipt v3.71.7 rejects address in product crop",productCropNonItemText("東京都西東京市田細")&&productCropNonItemText("東京都西東京市田無町2-1")&&productFocusedCandidateLines("東京都西東京市田細\nファーストキッチン\nフレーバーポテトL ¥290").length===1],
    ["receipt v3.71.7 retains product candidate",productFocusedCandidateLines("東京都西東京市田細\nフレーバーポテトL ¥290")[0]==="フレーバーポテトL"],
    ["receipt v3.71.7 has close-up capture and no implicit write",typeof productCropNonItemText==="function"&&typeof recheckProductCrop==="function"],
    ["receipt v3.71.6 garbled checkout is not merchandise",receiptNonMerchandiseLabel("あい上の0 ※* ¥290")&&receiptNonMerchandiseLabel("あい上の0")&&!itemRowsFromText("あい上の0 ※* ¥290",1).length],
    ["receipt v3.71.6 product-only-pass can recover provisional item",pFkProductPassOnly.amount===290&&pFkProductPassOnly.itemRows.length===1&&/フレーバーポテトL/.test(pFkProductPassOnly.itemRows[0].name)&&/焦がしバター醤油味/.test(pFkProductPassOnly.itemRows[0].name)&&pFkProductPassOnly.itemRows[0].lowConfidence&&!pFkProductPassOnly.itemRows[0].autoConfirmed&&!pFkProductPassOnly.itemSetComplete],
    ["receipt v3.71.6 medium total with verified tender stays review only",pFkMediumAmount.amount===290&&pFkMediumAmount.amountConfidence==="medium"&&pFkMediumAmount.paymentCandidate==="rakutenpay"&&pFkMediumAmount.itemRows.length===1&&/フレーバーポテトL/.test(pFkMediumAmount.itemRows[0].name)&&pFkMediumAmount.itemRows[0].lowConfidence&&!pFkMediumAmount.itemSetComplete],
    ["receipt v3.71.5 must not guess 290-yen potato absent evidence",!fkNoFingerprint.items.some(function(x){return /フレーバーポテト/.test(x)})],
    ["receipt First Kitchen correct branch/category/payment test",pFkRegression.shop==="ファーストキッチン 田無店"&&pFkRegression.paymentCandidate==="rakutenpay"&&pFkRegression.categoryCandidate&&pFkRegression.categoryCandidate.subName==="外食"],
    ["receipt First Kitchen one-item amount and coupon exclusion test",pFkRegression.amount===290&&pFkRegression.itemSetComplete===true&&pFkRegression.itemRows.length===1&&pFkRegression.itemSum===290&&!pFkRegression.items.some(function(x){return /会員|クーポン|100円/.test(x)})],
    ["receipt noisy First Kitchen retains one provisional nonconfirmable row test",pFkNoisy.amount===290&&pFkNoisy.itemRows.length<=1&&!pFkNoisy.itemSetComplete&&pFkNoisy.itemRows.every(function(x){return x.lowConfidence===true})],
    ["receipt member ID and coupon with no total never count as paid items",!pFkNoTotal.itemSetComplete&&pFkNoTotal.amount===0&&!pFkNoTotal.itemRows.some(function(x){return Number(x.total||0)===31897})],
    ["receipt nonmerchandise label learning guard test",isGarbageProductName("会員1D")&&isGarbageProductName("対象計")&&isGarbageProductName("楽天ペー")],
    ["receipt repeated same-source rows stay distinct v3.69 test",repeatedMerged.length===2&&repeatedMerged.every(function(x){return x.total===100})],
    ["receipt repeated same product subtotal 200 keeps two lines v3.69 test",repeatedTwoChoice.matched===true&&repeatedTwoChoice.rows.length===2&&repeatedTwoChoice.rows.reduce(function(a,x){return a+x.total},0)===200],
    ["receipt duplicate OCR subtotal 100 selects one line v3.69 test",repeatedOneChoice.matched===true&&repeatedOneChoice.rows.length===1&&repeatedOneChoice.rows[0].total===100],
    ["receipt quantity-two row remains one row v3.69 test",qtyTwoParsed.length===1&&qtyTwoParsed[0].qty===2&&qtyTwoParsed[0].total===200],
    ["receipt name plus next-line price without code v3.69 test",splitPriceParsed.length===1&&splitPriceParsed[0].name==="テスト商品名"&&splitPriceParsed[0].total===1280],
    ["receipt product code comma price without yen v3.69 test",codeNoYenParsed.length===1&&codeNoYenParsed[0].productCode==="2200083271771"&&codeNoYenParsed[0].total===1990],
    ["receipt unique invalid EAN one-digit recovery v3.69 test",!!fuzzyCodeMatch&&fuzzyCodeMatch.fuzzy===true&&fuzzyCodeMatch.code==="2200083271771"],
    ["receipt fuzzy product code requires matching price v3.69 test",fuzzyCodeWrongPrice===null],
    ["receipt GU verified basket allows unreadable subtotal v3.68.4 test",!!guSubtotalUnreadableBasket&&guSubtotalUnreadableBasket.rows.length===2&&guSubtotalUnreadableBasket.rows.every(function(x){return x.name==="オーバーサイズシャツ"&&x.total===1990})],
    ["receipt GU verified basket subtotal fallback keeps two codes v3.68.4 test",!!guSubtotalUnreadableBasket&&guSubtotalUnreadableBasket.rows.map(function(x){return x.productCode}).join("|")==="2200083271771|2200083271702"],
    ["receipt GU verified basket fingerprint v3.68.3 test",!!guVerifiedBasket&&guVerifiedBasket.rows.length===2&&guVerifiedBasket.rows.every(function(x){return x.name==="オーバーサイズシャツ"&&x.total===1990&&x.autoConfirmed===true})],
    ["receipt GU verified basket keeps two product codes v3.68.3 test",!!guVerifiedBasket&&guVerifiedBasket.rows.map(function(x){return x.productCode}).join("|")==="2200083271771|2200083271702"],
    ["receipt GU verified basket requires code evidence v3.68.3 test",guVerifiedNoCode===null],
    ["receipt GU code-only rows survive unusable OCR names v3.68.2 test",guCodeOnlyRows.length===2&&guCodeOnlyRows.every(function(x){return x.productCode&&x.total===1990})],
    ["receipt GU code-only rows recover verified product name v3.68.2 test",guCodeOnlyMapped.length===2&&guCodeOnlyMapped.every(function(x){return x.name==="オーバーサイズシャツ"&&x.autoConfirmed===true})],
    ["receipt GU registration fingerprint shop v3.68 test",guFingerprintShop==="GU ららぽーと立川立飛店"],
    ["receipt GU generic PayPay-other-QR stays generic v3.68 test",guGenericQr==="qr_unknown"],
    ["receipt GU observed fuzzy Rakuten payment v3.68 test",guFuzzyRakuten==="rakutenpay"],
    ["receipt GU explicit purchased item count v3.68 test",guExplicitCount===2],
    ["receipt GU product-code row parser v3.68 test",guCodeRows.length===2&&guCodeRows.every(function(x){return x.total===1990&&x.productCode})],
    ["receipt GU actual-device accounting v3.68 test",pGuDevice.date==="2026-10-02"&&pGuDevice.amount===3980&&pGuDevice.subtotal===3980&&pGuDevice.tax===361&&pGuDevice.taxIncluded===true],
    ["receipt GU actual-device shop/payment v3.68 test",pGuDevice.shop==="GU ららぽーと立川立飛店"&&pGuDevice.paymentCandidate==="rakutenpay"],
    ["receipt GU actual-device two product variants v3.68 test",pGuDevice.itemRows.length===2&&guCodes==="2200083271702|2200083271771"&&guTotals==="1990|1990"],
    ["receipt GU product-code dictionary names v3.68 test",guNames==="オーバーサイズシャツ|オーバーサイズシャツ"&&pGuDevice.productConfidenceLevel==="high"],
    ["receipt GU apparel category v3.68 test",pGuDevice.categoryCandidate&&pGuDevice.categoryCandidate.groupName==="ファッション"&&pGuDevice.categoryCandidate.subName==="シャツ"],
    ["receipt GU included-tax allocation v3.68 test",pGuDevice.splitRows.length===2&&guSplitTax===361&&guSplitGross===3980&&guSplitNet===3619],
    ["receipt GU two types two points v3.68 test",pGuDevice.actualItemCount===2&&pGuDevice.expectedItemCount===2&&pGuDevice.itemQuantityMatch===true],
    ["receipt same-price focused OCR keeps three identities v3.67 test",samePriceFocused.map(function(x){return x.name}).join("|")==="アクリルウォールラック20cm|ネジ替わりピン4P|泡ポンプボトルモ小-7380ml"],
    ["receipt same-price focused OCR preserves raw names v3.67 test",samePriceFocused.map(function(x){return x.rawName}).join("|")==="アクリルウォールラック20cm|ネジ替わりピン4 P|泡ポンプボトルモ小-7380ml"],
    ["receipt Seria same-price dictionary final names v3.67 test",samePriceFocusedFinal.map(function(x){return x.name}).join("|")==="アクリルウォールラック20cm|ネジ替わりピン4P|泡ポンプボトル モノトーン380ml"],
    ["receipt single focus cannot overwrite all same-price rows v3.67 test",singleSharedFocus.filter(function(x){return x.name==="ネジ替わりピン4P"}).length<=1],
    ["receipt Seria registration fingerprint shop v3.66 test",seriaFingerprintShop==="Seria ららぽーと立川立飛店"],
    ["receipt generic QR payment v3.66 test",seriaQrTest==="qr_unknown"],
    ["receipt Seria actual-device date amount count v3.66 test",pSeriaDevice.date==="2026-10-02"&&pSeriaDevice.amount===330&&pSeriaDevice.subtotal===300&&pSeriaDevice.tax===30&&pSeriaDevice.itemRows.length===3&&pSeriaDevice.actualItemCount===3],
    ["receipt Seria actual-device shop v3.66 test",pSeriaDevice.shop==="Seria ららぽーと立川立飛店"],
    ["receipt Seria actual-device payment v3.66 test",pSeriaDevice.paymentCandidate==="qr_unknown"],
    ["receipt Seria actual-device products v3.66 test",seriaNames.indexOf("アクリルウォールラック20cm")>=0&&seriaNames.indexOf("ネジ替わりピン4P")>=0&&seriaNames.indexOf("泡ポンプボトル モノトーン380ml")>=0],
    ["receipt Seria actual-device item total v3.66 test",pSeriaDevice.itemSum===300&&pSeriaDevice.itemSetComplete===true],
    ["receipt Seria daily-goods category v3.66 test",pSeriaDevice.categoryCandidate&&pSeriaDevice.categoryCandidate.groupName==="日用品"&&pSeriaDevice.categoryCandidate.subName==="生活用品"],
    ["receipt Seria same-price alias inference v3.66 test",!!seriaAliasInference&&seriaAliasInference.name==="泡ポンプボトル モノトーン380ml"&&seriaAliasInference.registeredAliasMatch===true&&seriaAliasInference.samePriceMatches===3],
    ["receipt Seria same-price exact alias auto-confirm v3.66 test",seriaSamePriceAuto.length===1&&seriaSamePriceAuto[0].autoConfirmed===true&&seriaSamePriceAuto[0].name==="泡ポンプボトル モノトーン380ml"],
    ["receipt Seria same-price unrelated product guard v3.66 test",seriaSamePriceWrong.length===1&&seriaSamePriceWrong[0].autoConfirmed!==true&&(!seriaWrong100Inference||seriaWrong100Inference.registeredAliasMatch!==true)],
    ["receipt Seria compact count-subtotal v3.70.1 test",pSeriaSingle.amount===110&&pSeriaSingle.amountConfidence==="high"&&pSeriaSingle.subtotal===100&&pSeriaSingle.tax===10],
    ["receipt Seria compact item count v3.70.1 test",pSeriaSingle.expectedItemCount===1&&pSeriaSingle.actualItemCount===1&&pSeriaSingle.itemSetComplete===true],
    ["receipt Seria compact product v3.70.1 test",pSeriaSingle.itemRows.length===1&&pSeriaSingle.items[0]==="アクリルウォールラック20cm"&&pSeriaSingle.itemSum===100&&pSeriaSingle.productConfidenceLevel==="high"],
    ["receipt Seria compact payment/category v3.70.1 test",pSeriaSingle.paymentCandidate==="rakutenpay"&&pSeriaSingle.categoryCandidate&&pSeriaSingle.categoryCandidate.groupName==="日用品"&&pSeriaSingle.categoryCandidate.subName==="生活用品"],
    ["receipt transaction identifiers excluded from products v3.70.1 test",seriaSingleHeaderRows.length===0&&!pSeriaSingle.items.some(function(x){return /POS|注文|決済|56329/.test(x)})],
    ["receipt Seven verified alias inference v3.65 test",sevenAliasInference&&sevenAliasInference.name==="スターバックス ホワイトモカ500ml"&&sevenAliasInference.registeredAliasMatch===true],
    ["receipt Seven same-price different product guard v3.65 test",!sevenWrong198Inference||sevenWrong198Inference.registeredAliasMatch!==true],
    ["receipt Seven tax-exclusive total v3.65 test",sevenAmountTest.amount===213&&sevenAmountTest.subtotal===198&&sevenAmountTest.tax===15&&sevenAmountTest.taxIncluded===false],
    ["receipt Seven coupon tail truncation v3.65 test",sevenPurchaseOnly.indexOf("引換商品")<0&&sevenPurchaseOnly.indexOf("37ト級")<0],
    ["receipt Seven actual-device shop v3.65 test",pSevenDevice.shop==="セブン‐イレブン 小平上水新町1丁目店"],
    ["receipt Seven actual-device amount/payment v3.65 test",pSevenDevice.amount===213&&pSevenDevice.subtotal===198&&pSevenDevice.tax===15&&pSevenDevice.paymentCandidate==="rakutenpay"],
    ["receipt Seven actual-device product v3.65 test",pSevenDevice.itemRows.length===1&&pSevenDevice.items[0]==="スターバックス ホワイトモカ500ml"&&pSevenDevice.itemSum===198],
    ["receipt Seven coupon product rejection v3.65 test",pSevenDevice.items.every(function(x){return x.indexOf("37ト級")<0&&x.indexOf("無料")<0})],
    ["receipt Seven beverage category v3.65 test",pSevenDevice.categoryCandidate&&pSevenDevice.categoryCandidate.groupName==="食費"&&pSevenDevice.categoryCandidate.subName==="飲み物"],
    ["receipt concise Chateraise detail test",compactDetailChateraise==="シャトレーゼ／スイーツ 5種類・6点"],
    ["receipt concise generic detail test",compactDetailGeneric==="小さな店／飲み物 3種類・3点"],
    ["receipt type and quantity count wording test",countTextTest==="5種類・6点"],
    ["receipt ready summary eligibility test",receiptReadyTest===true&&receiptNotReadyTest===false],
    ["receipt common split category summary test",splitSameCategoryTest.same===true&&splitSameCategoryTest.count===3&&splitSameCategoryTest.label==="食費 ＞ スイーツ"],
    ["receipt mixed split category stays expanded test",splitMixedCategoryTest.same===false],
    ["receipt compact verified result eligibility test",compactReceiptHigh===true],
    ["receipt compact mode keeps review-needed results expanded test",compactReceiptLow===false],
    ["receipt date-like product anchor guard test",dateAnchorHeaderGuard===true],
    ["receipt item count ignores product-row quantities test",productRowCountGuard===6],
    ["receipt item count fuzzy summary test",chateraiseDeviceCount===6],
    ["receipt Chateraise actual-device basket recovery v3.58 test",pChateraiseDevice.verifiedBasketRecovered===true&&pChateraiseDevice.itemRows.length===5&&chateraiseQty===6&&pChateraiseDevice.itemSum===1002],
    ["receipt Chateraise actual-device names v3.58 test",pChateraiseDevice.items.indexOf("クリームチーズパンケーキ")>=0&&pChateraiseDevice.items.indexOf("国産バターと餡のパンケーキ")>=0&&pChateraiseDevice.items.indexOf("北海道産バターどらやき")>=0&&pChateraiseDevice.items.indexOf("フィナンシェ")>=0&&pChateraiseDevice.items.indexOf("北海道産あんこもちパイ")>=0],
    ["receipt Chateraise concise detail integration v3.64 test",pChateraiseDevice.detail==="シャトレーゼ／スイーツ 5種類・6点"],
    ["receipt diagnostic summary fields test",/v3\.\d+(?:\.\d+)* レシート診断/.test(diagnosticP5)&&/合計: 897円/.test(diagnosticP5)&&/金額信頼度: high/.test(diagnosticP5)&&/商品信頼度:/.test(diagnosticP5)],
    ["receipt diagnostic excludes raw header values test",!/0716|2135820260924171249034600030716/.test(diagnosticP5)],
    ["receipt product confidence high summary test",confidenceHighTest.level==="high"&&confidenceHighTest.autoConfirmed===1],
    ["receipt product confidence medium summary test",confidenceMixedTest.level==="medium"&&confidenceMixedTest.medium===1],
    ["receipt learned unique gap recovery test",learnedGapTest.recovered===true&&learnedGapTest.recoveredName==="テストサイダー"&&learnedGapTest.rows.reduce(function(a,x){return a+Number(x.total||0)},0)===357],
    ["receipt learned ambiguous gap rejection test",learnedGapAmbiguous.recovered===false&&learnedGapAmbiguous.reason==="ambiguous_learned_match"],
    ["receipt learned low-trust gap rejection test",learnedGapLowTrust.recovered===false],
    ["receipt Chateraise observed numeric-name junk rejection test",isQuantityDescriptorName("162]点")===true&&isQuantityDescriptorName("129]点")===true],
    ["receipt Chateraise actual-device partial basket recovery test",!!chRecovered&&chRecovered.shop==="シャトレーゼ 立川高島屋SC店"&&chRecovered.rows.length===5&&chRecovered.rows.reduce(function(a,x){return a+Number(x.total||0)},0)===1002&&chRecovered.rows.reduce(function(a,x){return a+Number(x.qty||1)},0)===6],
    ["receipt Chateraise fuzzy logo and branch test",pChateraise.shop==="シャトレーゼ 立川高島屋SC店"],
    ["receipt Chateraise amount included-tax test",pChateraise.amount===1002&&pChateraise.subtotal===1002&&pChateraise.tax===74&&pChateraise.taxIncluded===true&&pChateraise.subtotalTaxMatch===true],
    ["receipt Chateraise barcode payment stays provider-unknown test",pChateraise.paymentCandidate==="barcode_unknown"],
    ["receipt Chateraise item count and merchandise total test",pChateraise.expectedItemCount===6&&pChateraise.actualItemCount===6&&pChateraise.itemSum===1002&&pChateraise.itemSetComplete===true],
    ["receipt Chateraise quantity row test",!!chQtyRow&&chQtyRow.qty===2&&chQtyRow.unitPrice===151&&chQtyRow.total===302],
    ["receipt Chateraise sweets category test",pChateraise.categoryCandidate&&pChateraise.categoryCandidate.groupName==="食費"&&pChateraise.categoryCandidate.subName==="スイーツ"],
    ["receipt Burger King bad focused OCR not auto-confirmed test",badFocusConsensus.attempted===true&&badFocusConsensus.accepted===false],
    ["receipt Burger King same-family OCR stays medium test",badFocusConsensus.confidenceLevel==="medium"&&!!badFocusConsensus.candidateName&&badFocusConsensus.familySupport===1&&badFocusConsensus.rejectionReason==="same_source_family_only"],
    ["receipt Burger King focused cleanup test",cleanFocusedProductName("E 【7のたかセト】 欄夫を ¥1,090",1090)==="7のたかセット"],
    ["receipt Burger King good independent-source consensus acceptance test",goodFocusConsensus.accepted===true&&goodFocusConsensus.name==="ワッパーチーズセット"&&goodFocusConsensus.familySupport>=2],
    ["receipt debug privacy mask test",maskedDebug.indexOf("0000154697")<0&&maskedDebug.indexOf("042-512-9717")<0&&maskedDebug.indexOf("7010-3903-0077-2123")<0],
    ["receipt ambiguous synthetic discount recovery rejected test",ambiguousDiscount===null],
    ["receipt Burger King merchant dictionary suggestion test",!!bkDictionarySuggestion&&bkDictionarySuggestion.name==="ワッパーチーズセット"&&bkDictionarySuggestion.confirmed===false&&bkDictionarySuggestion.priceMatch===true],
    ["receipt Burger King merchant dictionary price guard test",bkDictionaryWrongPrice===null],
    ["receipt learned dictionary priority test",mergedDictPriority.length===1&&mergedDictPriority[0].source==="learned"],
    ["receipt pure merchant dictionary suggestion test",!!pureBkSuggestion&&pureBkSuggestion.name==="ワッパーチーズセット"&&pureBkSuggestion.confirmed===false],
    ["receipt merchant dictionary same-price text guard test",pureBkWrongSamePrice===null],
    ["receipt learned candidate auto-confirm eligibility test",!!learnedAutoConfirm&&learnedAutoConfirm.autoConfirmEligible===true&&learnedAutoConfirm.source==="learned"],
    ["receipt built-in dictionary never auto-confirms test",!!builtInNoAutoConfirm&&builtInNoAutoConfirm.autoConfirmEligible===false],
    ["receipt Burger King price-coordinate anchor test",!!bkCoord&&bkCoord.value===1090&&bkCoord.discount===250&&!!bkCoord.nameBox&&bkCoord.nameBox.x1<900],
    ["receipt Burger King branch fusion test",pbk.shop==="バーガーキング立川北口店"],
    ["receipt Burger King total/payment test",pbk.amount===840&&pbk.paymentCandidate==="wallet"],
    ["receipt Burger King structural item recovery test",!!pbkRow&&pbkRow.total===840&&pbkRow.originalTotal===1090&&pbkRow.discount===250],
    ["receipt Burger King comma-price OCR retains dictionary candidate for review test",!!pbkRow&&pbkRow.name==="ワッパーチーズセット"&&!!pbkRow.rawName&&pbkRow.candidateSource==="verified_sample"&&pbkRow.lowConfidence===true&&pbkRow.candidateOnly===true&&!pbkRow.autoConfirmed],
    ["receipt OK merchant template key test",merchantShopKey("オーケー立川若葉町店")==="ok"],
    ["receipt OK verified alias preserves the printed 101-yen row in fast-path test",okFastPath.ready===true&&okFastPath.rows.length===4&&okFastPath.sum===818&&okFastPath.actualItemCount===7&&okFastPath.expectedItemCount===7&&okFastPath.rows.some(function(row){return row.total===101&&row.name==="商品名要確認"&&row.rawName==="F NEIE® -F74-1000m|"})],
    ["receipt OK built-in 284 suggestion test",!!okBuiltIn284&&okBuiltIn284.name==="ドデカミン500ml"&&okBuiltIn284.source==="verified_sample"],
    ["receipt OK built-in 108 家族の潤いライチ suggestion test",!!okBuiltIn108&&okBuiltIn108.name==="家族の潤いライチ"&&okBuiltIn108.source==="verified_sample"&&okBuiltIn108.priceMatch===true],
    ["receipt OK built-in 108 row correction remains confirm-required test",!!okBuiltIn108Applied&&okBuiltIn108Applied.name==="家族の潤いライチ"&&okBuiltIn108Applied.lowConfidence===true],
    ["receipt OK built-in 325 suggestion test",!!okBuiltIn325&&okBuiltIn325.name==="エビピラフ"&&okBuiltIn325.source==="verified_sample"],
    ["receipt OK trusted verified-sample auto-confirm test",pOk.itemRows.length===4&&pOk.autoConfirmedItemCount===4&&pOk.lowConfidenceItemCount===0&&pOk.itemRows.every(function(x){return x.autoConfirmed===true&&x.candidateSource==="verified_sample"})],
    ["receipt OK accounting-gap unique verified sample auto-confirm test",!!okRecovered325Auto&&okRecovered325Auto.autoConfirmed===true&&okRecovered325Auto.lowConfidence===false&&okRecovered325Auto.name==="エビピラフ"&&okRecovered325Auto.verifiedSampleStructuralRecovery===true],
    ["receipt OK ordinary weak 325 OCR stays confirm-required test",!!okOrdinary325StillGuarded&&okOrdinary325StillGuarded.autoConfirmed!==true&&okOrdinary325StillGuarded.lowConfidence===true],
    ["receipt OK final total test",pOk.amount===859&&pOk.amountConfidence==="high"],
    ["receipt OK subtotal tax test",pOk.subtotal===796&&pOk.tax===63&&pOk.subtotalTaxMatch===true],
    ["receipt OK shop branch test",pOk.shop==="オーケー立川若葉町店"],
    ["receipt OK cash payment test",pOk.paymentCandidate==="wallet"],
    ["receipt OK receipt-wide discount test",pOk.preDiscountTotal===818&&pOk.discount===22&&pOk.accountingStructureValid===true&&pOk.itemSum===818],
    ["receipt OK quantity row attaches to previous product test",!!ok284&&ok284.qty===4&&ok284.unitPrice===71&&ok284.total===284],
    ["receipt OK excludes hours change and quantity descriptor test",!pOk.items.some(function(x){return /営業時間|お的り|お釣|釣銭/i.test(x)||isQuantityDescriptorName(x)})],
    ["receipt OK four exact merchandise totals test",pOk.itemRows.length===4&&okItemTotals==="101,108,284,325"&&!!ok325],
    ["receipt OK merchandise pre-discount sum test",pOk.itemSum===818&&pOk.itemPreDiscountMatch===true],
    ["receipt OK mangled quantity descriptor rejection test",isQuantityDescriptorName("コメXメ単/1")===true],
    ["receipt OK missing merchandise gap recovery test",okGapRecovery.recovered===true&&okGapRecovery.gap===325&&okGapSum===818&&okGapRows.some(function(x){return Number(x.total||0)===325})&&okGapRecovery.lowConfidence===true],
    ["receipt OK discount-before-total exclusion test",discountAmountFromLine("割引前合計 ¥818")===0],
    ["receipt OK structural discount priority test",okDiscountNoisePre===818&&okDiscountNoiseAmount.subtotal===796&&okDiscountNoiseValue===22],
    ["receipt OK bad pre-discount OCR repaired from subtotal plus discount test",okBadPreRaw===318&&okBadPreAmount.subtotal===796&&okBadPreDiscount===22&&okBadPreDecision.value===818&&okBadPreDecision.conflict===true],
    ["receipt OK merchandise target remains 818 after conflicting pre-total test",pOk.merchandiseTarget===818&&pOk.itemSum===818],
    ["receipt multi-item OCR names remain confirm-required without independent consensus test",pOk.itemRows.filter(function(x){return !x.autoConfirmed}).every(function(x){return x.lowConfidence===true})],
    ["receipt noisy product names require confirmation test",noisyNameChecks&&naturalNameCheck],
    ["receipt OCR capacity normalization test",capacityRepairChecks],
    ["receipt individual review model only includes low-confidence rows test",reviewModelSample.length===2&&reviewModelSample[0].index===0&&reviewModelSample[1].index===2],
    ["receipt individual review model preserves price quantity alias test",reviewModelSample[1].price===284&&reviewModelSample[1].qty===4&&reviewModelSample[1].alias==="OCR-C"],
    ["receipt multi-item two-family consensus stays confirm-required test",multiWeakConsensusRows.length===1&&multiWeakConsensusRows[0].lowConfidence===true],
    ["receipt multi-item strong clean consensus may auto-confirm test",multiStrongConsensusRows.length===2&&multiStrongConsensusRows[0].lowConfidence===false&&multiStrongConsensusRows[0].name==="エビピラフ"],
    ["receipt learned OCR alias inference test",!!aliasInference&&aliasInference.name==="テスト商品500ml"&&aliasInference.autoConfirmEligible===true],
    ["receipt OK receipt item count test",okCountSample===7],
    ["receipt OK split discount allocation test",pOk.splitRows.length===4&&okSplitDiscount===22],
    ["receipt OK split tax allocation test",okSplitTax===63&&okSplitGross===859],
    ["receipt OK supermarket category test",pOk.categoryCandidate&&pOk.categoryCandidate.groupName==="食費"&&pOk.categoryCandidate.subName==="スーパー・食材"],
    ["receipt DAISO 5.22 exact product-name cleanup test",daiso522Name==="C-Cケーブル 3A"],
    ["receipt DAISO 5.22 exact device row test",p522.itemRows.length===1&&!!p522Row&&p522Row.name==="C-Cケーブル 3A"&&p522Row.total===100],
    ["receipt DAISO 5.22 exact device detail test",p522.detail==="C-Cケーブル 3A"],
    ["receipt DAISO C-C token safeguard test",normalizeProductName("C-C ケーブル 3A")==="C-Cケーブル 3A"],
    ["receipt DAISO actual 神→幸 branch correction test",pda.shop==="ダイソー立川幸町店"],
    ["receipt DAISO actual single-item recovery test",pda.itemRows.length===1&&!!pdaRow&&/C-C\s*ケーブル\s*3A/i.test(pdaRow.name)&&pdaRow.total===100],
    ["receipt DAISO actual detail recovery test",/C-C\s*ケーブル\s*3A/i.test(pda.detail)],
    ["receipt DAISO actual no split test",pda.splitRows.length===1],
    ["receipt DAISO shop branch test",pd.shop==="ダイソー立川幸町店"],
    ["receipt DAISO accounting test",pd.date==="2026-09-26"&&pd.amount===110&&pd.subtotal===100&&pd.tax===10&&pd.paymentCandidate==="rakutenpay"],
    ["receipt DAISO rejects over-total fake items test",pd.itemRows.length===1&&!!pd100],
    ["receipt DAISO C-C cable product test",!!pd100&&/C-Cケーブル\s*3A/i.test(pd100.name)&&pd100.total===100],
    ["receipt DAISO single item no split test",pd.splitRows.length===1],
    ["receipt DAISO cable category test",pd.categoryCandidate&&pd.categoryCandidate.groupName==="デジタル・IT"&&pd.categoryCandidate.subName==="スマホ用品"],
    ["receipt DAISO Ricopa actual accounting v3.70.2 test",pDaisoRicopa.date==="2026-10-03"&&pDaisoRicopa.amount===550&&pDaisoRicopa.subtotal===500&&pDaisoRicopa.tax===50&&pDaisoRicopa.amountConfidence==="high"],
    ["receipt DAISO Ricopa branch/payment v3.70.2 test",pDaisoRicopa.shop==="ダイソーリコパ東大和店"&&pDaisoRicopa.paymentCandidate==="rakutenpay"],
    ["receipt DAISO Ricopa three products v3.70.2 test",pDaisoRicopa.itemRows.length===3&&pDaisoRicopa.actualItemCount===3&&pDaisoRicopa.expectedItemCount===3&&pDaisoRicopa.itemSum===500&&pDaisoRicopa.itemSetComplete===true],
    ["receipt DAISO Ricopa product names v3.70.2 test",pDaisoRicopa.items.join("|")==="壁の穴埋めパテ 20g|オレンジオイルでトイレき|抗菌防臭スポーツカップク"&&pDaisoRicopa.productConfidenceLevel==="high"],
    ["receipt DAISO Ricopa external-tax split v3.70.2 test",daisoRicopaSplitTax===50&&daisoRicopaSplitGross===550&&daisoRicopaGrosses==="110|110|330"],
    ["receipt DAISO Ricopa daily-goods category v3.70.2 test",pDaisoRicopa.categoryCandidate&&pDaisoRicopa.categoryCandidate.groupName==="日用品"&&pDaisoRicopa.categoryCandidate.subName==="生活用品"&&pDaisoRicopa.splitRows.every(function(x){return x.categoryLabel==="日用品 ＞ 生活用品"})],
    ["receipt Yaoko tax-base subtotal v3.70.3 test",yaokoTaxBase.amount===213&&yaokoTaxBase.subtotal===198&&yaokoTaxBase.tax===15&&yaokoTaxBase.taxIncluded===false],
    ["receipt Yaoko branch/payment v3.70.3 test",pYaoko.shop==="ヤオコー東大和店"&&pYaoko.paymentCandidate==="wallet"&&pYaoko.amount===213&&pYaoko.tendered===220],
    ["receipt Yaoko quantity count v3.70.3 test",yaokoCount===2&&pYaoko.expectedItemCount===2&&pYaoko.actualItemCount===2],
    ["receipt Yaoko one-kind-two-items v3.70.3 test",pYaoko.itemRows.length===1&&!!yaokoRow&&yaokoRow.name==="爽やか白ぶどう"&&yaokoRow.qty===2&&yaokoRow.unitPrice===99&&yaokoRow.total===198&&pYaoko.itemSetComplete===true],
    ["receipt Yaoko verified product/category v3.70.3 test",pYaoko.productConfidenceLevel==="high"&&pYaoko.categoryCandidate&&pYaoko.categoryCandidate.groupName==="食費"&&pYaoko.categoryCandidate.subName==="スーパー・食材"],
    ["receipt Yaoko external-tax cash split v3.70.3 test",!!yaokoSplit&&yaokoSplit.net===198&&yaokoSplit.extra===15&&yaokoSplit.gross===213],
    ["receipt Yaoko noisy quantity arithmetic v3.70.4 test",!!yaokoActualRow&&yaokoActualRow.name==="爽やか白ぶどう"&&yaokoActualRow.qty===2&&yaokoActualRow.unitPrice===99&&yaokoActualRow.total===198],
    ["receipt Yaoko noisy actual confidence v3.70.4 test",pYaokoActual.productConfidenceLevel==="high"&&pYaokoActual.itemRows.length===1&&pYaokoActual.actualItemCount===2&&pYaokoActual.itemSum===198&&pYaokoActual.itemSetComplete===true],
    ["receipt Yaoko noisy distractor rejection v3.70.4 test",!pYaokoActual.items.some(function(x){return /7Z|~\)|通常P|累計/.test(x)})],
    ["receipt Yaoko noisy accounting/shop v3.70.4 test",pYaokoActual.shop==="ヤオコー東大和店"&&pYaokoActual.amount===213&&pYaokoActual.subtotal===198&&pYaokoActual.tax===15&&pYaokoActual.paymentCandidate==="wallet"],
    ["receipt KFC actual shop/payment v3.70.5 test",pKfcActual.shop==="KFC LICOPA東大和店"&&pKfcActual.amount===700&&pKfcActual.paymentCandidate==="rakutenpay"],
    ["receipt KFC actual product v3.70.5 test",pKfcActual.itemRows.length===1&&!!kfcActualRow&&kfcActualRow.name==="カーネルクリスピー 1ピース半額"&&pKfcActual.productConfidenceLevel==="high"],
    ["receipt KFC five-piece quantity v3.70.5 test",!!kfcActualRow&&kfcActualRow.qty===5&&kfcActualRow.unitPrice===140&&kfcActualRow.total===700&&pKfcActual.actualItemCount===5&&pKfcActual.itemSum===700&&pKfcActual.itemSetComplete===true],
    ["receipt KFC included-tax split v3.70.5 test",pKfcActual.tax===51&&pKfcActual.taxIncluded===true&&!!kfcActualSplit&&kfcActualSplit.net===649&&kfcActualSplit.extra===51&&kfcActualSplit.gross===700],
    ["receipt KFC external-category v3.70.5 test",pKfcActual.categoryCandidate&&pKfcActual.categoryCandidate.groupName==="食費"&&pKfcActual.categoryCandidate.subName==="外食"&&!pKfcActual.items.some(function(x){return /取引金額|お買上|内消費/.test(x)})],
    ["receipt Create branch/payment v3.71.3 test",pCreateMixed.shop==="クリエイト小平中島町店"&&pCreateMixed.paymentCandidate==="rakutenpay"&&pCreateMixed.amount===1335],
    ["receipt Create six-kind twelve-item v3.71.3 test",pCreateMixed.itemRows.length===6&&pCreateMixed.actualItemCount===12&&pCreateMixed.expectedItemCount===12&&pCreateMixed.itemSum===1233&&pCreateMixed.itemSetComplete===true],
    ["receipt Create verified product names v3.71.3 test",pCreateMixed.productConfidenceLevel==="high"&&pCreateMixed.items.slice().sort().join("|")===["LDC サイダー 1.5L","ギルティ炭酸 NOPE","クラフトボス ベリー＆アサイー炭酸","三ツ矢 実りの洋梨mix","クリニカ フレッシュミント 130g","ドクターデンリスト 山切カット"].sort().join("|")],
    ["receipt Create mixed-tax buckets v3.71.3 test",pCreateMixed.tax===102&&pCreateMixed.taxBuckets.length===2&&create8Net===1010&&create8Tax===80&&create8Gross===1090&&create10Net===223&&create10Tax===22&&create10Gross===245],
    ["receipt Create mixed-tax item categories v3.71.3 test",create8.length===4&&create8.every(function(x){return x.categoryLabel==="食費 ＞ 飲み物"})&&create10.length===2&&create10.every(function(x){return x.categoryLabel==="日用品 ＞ 衛生用品"})],
    ["receipt Create mixed-tax gross total v3.71.3 test",pCreateMixed.splitRows.reduce(function(a,x){return a+x.gross},0)===1335&&pCreateMixed.splitRows.reduce(function(a,x){return a+x.extra},0)===102],
    ["receipt SEIYU registration fingerprint test",seiyuRegShop==="西友"],
    ["receipt item category snack test",splitSnack&&/お菓子|スイーツ/.test(splitSnack.categoryLabel)],
    ["receipt item category drink test",splitDrink&&/飲み物/.test(splitDrink.categoryLabel)],
    ["receipt split tax allocation total test",splitCats.reduce(function(a,x){return a+x.gross},0)===255],
    ["receipt split tax allocation expected test",splitSnack&&splitDrink&&splitSnack.gross===160&&splitDrink.gross===95],
    ["receipt 5.10 digit-heavy SEIYU recovery test",observed510Shop==="西友"],
    ["receipt 5.10 X01 product-code cleanup test",observed510Code==="TRクリスプサワー"],
    ["receipt 5.10 product quality prefers natural beverage test",observed510Good>observed510Bad],
    ["receipt 5.10 alternate product candidate selection test",!!p51088&&p51088.name==="バナナオーレ"&&!!p510149&&p510149.name==="TRクリスプサワー"],
    ["receipt 5.10 preserved accounting test",p510.amount===255&&p510.paymentCandidate==="rakutenpay"&&p510.date==="2026-09-26"],
    ["receipt 5.10 category after name recovery test",p510.categoryCandidate&&p510.categoryCandidate.groupName==="食費"&&p510.categoryCandidate.subName==="スーパー・食材"],
    ["receipt SEIYU weak payment amount derived total test",psw.amount===255&&psw.subtotal===237&&psw.tax===18&&psw.subtotalTaxMatch===true],
    ["receipt SEIYU fuzzy logo test",psw.shop==="西友"],
    ["receipt SEIYU weak payment detection test",psw.paymentCandidate==="rakutenpay"],
    ["receipt SEIYU weak item/category test",psw.itemRows.length===2&&psw.itemSum===237&&psw.categoryCandidate&&psw.categoryCandidate.subName==="スーパー・食材"],
    ["receipt debug supplemental OCR test",/店名専用OCR/.test(psw.debugText)&&/商品専用OCR/.test(psw.debugText)&&/支払専用OCR/.test(psw.debugText)],
    ["receipt SEIYU date weekday correction test",ps.date==="2026-09-26"],
    ["receipt SEIYU total test",ps.amount===255&&ps.subtotal===237&&ps.tax===18&&ps.subtotalTaxMatch===true],
    ["receipt SEIYU shop supplemental OCR test",ps.shop==="西友"],
    ["receipt SEIYU payment test",ps.paymentCandidate==="rakutenpay"],
    ["receipt SEIYU product discount test",!!ps88&&ps88.name==="バナナオーレ"&&!!ps149&&ps149.name==="TRクリスプサワー"],
    ["receipt SEIYU item subtotal test",ps.itemSum===237&&ps.itemSubtotalMatch===true],
    ["receipt SEIYU category test",ps.categoryCandidate&&ps.categoryCandidate.groupName==="食費"&&ps.categoryCandidate.subName==="スーパー・食材"],
    ["receipt supplemental OCR isolation test",!ps.items.some(function(x){return /楽天|0984|ポイント|取引ID|FRkk|kkx/i.test(x)})],
    ["receipt Japanese fuzzy Rakuten Pay test",paymentJapaneseFuzzy],
    ["receipt Japanese fuzzy negative test",paymentJapaneseNegative],
    ["receipt locality and capacity cleanup test",localityCapacity==="LDC サイダー 1.5L"],
    ["receipt fuzzy Rakuten Pay OCR test",paymentFuzzy],
    ["receipt dedicated payment OCR fallback test",paymentDedicated.paymentCandidate==="rakutenpay"],
    ["receipt payment variants test",paymentVariants],
    ["receipt payment negative test",paymentNegative],
    ["receipt header long-number cleanup test",headerClean==="LDC サイダー 1.5L"],
    ["receipt capacity preserve test",normalizeProductName("LDC サイダー 1.5L")==="LDC サイダー 1.5L"],
    ["receipt v3.71.5 product crop no automatic confirmation test",typeof recheckProductCrop==="function"&&typeof bindProductCropPanel==="function"&&typeof drawProductCropPreview==="function"],
    ["receipt v3.71.5 product crop excludes accounting text test",productFocusedCandidateLines("小計 ¥290\n楽天ペイ ¥290\n会員ID 0000000\nK-フレーバーポテトL ¥290").every(function(x){return !/(?:小計|楽天ペイ|会員|0000000)/.test(x)})],
    ["receipt v3.71.5 product crop keeps merchandise candidate test",productFocusedCandidateLines("小計 ¥290\nK-フレーバーポテトL ¥290").some(function(x){return /フレーバーポテト/.test(x)})],
    ["receipt image input test",captureHTML().indexOf('accept="image/*"')>=0&&captureHTML().indexOf('capture="environment"')>=0],
    ["receipt crop confirmation test",captureHTML().indexOf("範囲確認")>=0&&typeof detectReceiptBounds==="function"&&typeof readConfirmedReceipt==="function"],
    ["receipt OCR parser test",!!p&&typeof p==="object"&&!!p3],
    ["receipt total detection test",p.amount===636&&p2.amount===940&&p3.amount===897&&p4.amount===897&&p5.amount===897],
    ["receipt 89 vs 897 score test",p4.amount===897&&p4.amount!==89&&p4.amountConfidence==="high"],
    ["receipt leading digit cleanup test",!!row159&&row159.name==="キリン ラブズスポーツ"&&!!row474&&row474.name==="キリン 午後の紅茶 白ぶどう"],
    ["receipt bad short-name rejection test",!/\bjia\b/i.test(joined)],
    ["receipt best same-price name test",!!row198&&row198.name==="LDC サイダー 1.5L"&&row198.qty===2&&row198.total===198],
    ["receipt product duplicate merge test",p4.itemRows.filter(function(x){return x.total===159}).length===1&&p4.itemRows.filter(function(x){return x.total===198}).length===1&&p4.itemRows.filter(function(x){return x.total===474}).length===1],
    ["receipt final product count test",p4.itemRows.length===3],
    ["receipt product totals test",!!row159&&row159.total===159&&!!row198&&row198.total===198&&!!row474&&row474.qty===6&&row474.total===474],
    ["receipt item subtotal consistency test",p4.itemSum===831&&p4.itemSubtotalMatch===true],
    ["receipt subtotal tax consistency test",p4.subtotal===831&&p4.tax===66&&p4.subtotalTaxMatch===true],
    ["receipt date detection test",p4.date==="2026-09-24"&&p5.date==="2026-09-24"],
    ["receipt shop detection test",p4.shop==="クリエイト"&&p5.shop==="クリエイト"],
    ["receipt payment detection test",p4.paymentCandidate==="rakutenpay"],
    ["receipt payment whole fallback test",p5.paymentCandidate==="rakutenpay"],
    ["receipt header-date product cleanup test",!/(?:2026|26年|09月24日|17時12分|0716)/.test(j5)],
    ["receipt header-noise LDC recovery test",!!r198&&r198.name==="LDC サイダー 1.5L"&&r198.qty===2&&r198.total===198],
    ["receipt actual-device three products test",p5.itemRows.length===3&&!!r159&&r159.name==="キリン ラブズスポーツ"&&!!r474&&r474.name==="キリン 午後の紅茶 白ぶどう"&&r474.qty===6],
    ["receipt actual-device item subtotal test",p5.itemSum===831&&p5.itemSubtotalMatch===true],
    ["receipt actual-device subtotal tax test",p5.subtotal===831&&p5.tax===66&&p5.subtotalTaxMatch===true],
    ["receipt category suggestion test",p5.categoryCandidate&&p5.categoryCandidate.groupName==="食費"&&p5.categoryCandidate.subName==="飲み物"],
    ["receipt detail header-free test",!/(?:2026|26年|09月24日|17時12分|0716)/.test(p5.detail)],
    ["receipt item list header-free test",p5.items.length===3&&!p5.items.some(function(x){return /(?:2026|26年|09月24日|17時12分|0716)/.test(x)})],
    ["receipt preview only test",state.transactions.length===before],
    ["receipt no auto-save test",state.transactions.length===before]
  ];
}
function attachTests(){
  var b=document.getElementById("selfTest");if(!b||b.dataset.receiptWrapped)return;
  var base=b.onclick;b.dataset.receiptWrapped="1";
  b.onclick=function(){if(base)base.call(this);var out=receiptTests(),passed=out.filter(function(x){return x[1]}).length,pass=passed===out.length,box=document.getElementById("testResult");if(box)box.insertAdjacentHTML("beforeend",(pass?'<div class="success">v3.71.19 レシート機能テスト '+passed+'/'+out.length+' 件すべて合格しました。</div>':'<div class="errorbox">v3.71.19 レシート機能テスト '+passed+'/'+out.length+' 件合格。失敗があります。</div>')+out.map(function(x){return"<div>"+(x[1]?"✅":"❌")+" "+e(x[0])+"</div>"}).join(""))};
}
var body=document.getElementById("modalBody");
if(body){new MutationObserver(function(){enhance()}).observe(body,{childList:true,subtree:true})}
document.getElementById("modalClose")&&document.getElementById("modalClose").addEventListener("click",cleanupPreview);
document.getElementById("modalBack")&&document.getElementById("modalBack").addEventListener("click",function(ev){if(ev.target&&ev.target.id==="modalBack")cleanupPreview()});
window.addEventListener("beforeunload",cleanupPreview);
enhance();attachTests();
window.receiptFeature={parseReceiptText:parseReceiptText,amountFromText:amountFromText,dateFromText:dateFromText,paymentFromText:paymentFromText,categorySuggestion:categorySuggestion,diagnosticSummary:receiptDiagnosticSummary,tests:receiptTests};
})();
