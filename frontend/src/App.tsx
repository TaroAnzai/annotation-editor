import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import type {PointerEvent as ReactPointerEvent,WheelEvent as ReactWheelEvent} from 'react'
import {Box,clamp,constrainView,fitBoxes,placeBoxLabel,viewSize,ordered,groupedClasses,tileName} from './editor'
import {ChevronDown,ChevronRight,Folder,Save,Check,Clock3,RotateCcw,RotateCw,Maximize,ZoomIn} from 'lucide-react'
import Manager from './Manager'

type FolderNode={id:string;name:string;path:string;children:FolderNode[]}
type Dataset={id:string;name:string;path:string;images:number;editable:boolean}
type ImageRow={id:string;name:string;status:string;modified:boolean;label_exists:boolean;bbox_count:number;label_error:boolean}
type Detail={id:string;name:string;width:number;height:number;editable:boolean;classes:string[];status:{status:string;modified:boolean};annotations:{boxes:Box[];version:string;error:string|null}}
type TransitionTiming={action:'review'|'next'|'previous';started:number;image_id:string;next_image_id:string;save_ms:number;status_ms:number;detail_ms:number}
type Pending={run:()=>Promise<void>|void;label:string}
const api=async<T,>(url:string,init?:RequestInit):Promise<T>=>{const r=await fetch(url,init);if(!r.ok){let d;try{d=await r.json()}catch{}throw new Error(d?.detail||`${r.status} ${r.statusText}`)}return r.json()}
const put=<T,>(url:string,body:unknown)=>api<T>(url,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
const statusText=(s:string)=>({unreviewed:'未確認',provisional:'仮アノテーション',unannotated:'未アノテーション',reviewed:'確認済み',held:'保留'} as Record<string,string>)[s]||s
const clone=(v:Box[])=>v.map(b=>({...b}))
const boxLabelFont="700 16px Inter, 'Noto Sans JP', system-ui, sans-serif"
let labelMeasureContext:CanvasRenderingContext2D|null|undefined
function boxLabelWidth(label:string){
 if(labelMeasureContext===undefined){
  try{labelMeasureContext=document.createElement('canvas').getContext('2d')}catch{labelMeasureContext=null}
 }
 if(labelMeasureContext){labelMeasureContext.font=boxLabelFont;return Math.ceil(labelMeasureContext.measureText(label).width)+10}
 return Math.ceil([...label].reduce((width,char)=>width+(char.charCodeAt(0)>255?16:9),0))+10
}
function Tree({node,onSelect,selected,depth=0,datasets,counts}:{node:FolderNode;onSelect:(path:string)=>void;selected:string;depth?:number;datasets:Dataset[];counts:Record<string,{reviewed:number;images:number}>}){
 const [open,setOpen]=useState(depth<2);const matches=datasets.filter(d=>d.path===node.path||d.path.startsWith(node.path+'/'));const exact=datasets.find(d=>d.path===node.path)
 return <><div className={'tree-row '+(selected===node.path?'selected':'')} style={{paddingLeft:8+depth*15}} onClick={()=>onSelect(node.path)}><button onClick={e=>{e.stopPropagation();setOpen(!open)}}>{node.children.length?(open?<ChevronDown size={14}/>:<ChevronRight size={14}/>):<span className="inline-block w-[14px]"/>}</button><Folder size={14} className="text-sky-400 shrink-0"/><span className="truncate" title={node.path}>{node.name}</span>{exact&&<small>{counts[exact.id]?.reviewed??0}/{counts[exact.id]?.images??exact.images}</small>}{!exact&&matches.length===1&&depth===1&&<small>{counts[matches[0].id]?.reviewed??0}/{counts[matches[0].id]?.images??matches[0].images}</small>}</div>{open&&node.children.map(c=><Tree key={c.id} node={c} onSelect={onSelect} selected={selected} depth={depth+1} datasets={datasets} counts={counts}/>)}</>
}
function EditorApp({onManage}:{onManage:()=>void}){
 const [tree,setTree]=useState<FolderNode|null>(null),[datasets,setDatasets]=useState<Dataset[]>([]),[counts,setCounts]=useState<Record<string,{reviewed:number;images:number}>>({}),[selectedPath,setSelectedPath]=useState(''),[candidates,setCandidates]=useState<Dataset[]>([]),[dataset,setDataset]=useState<Dataset|null>(null),[images,setImages]=useState<ImageRow[]>([]),[index,setIndex]=useState(0),[detail,setDetail]=useState<Detail|null>(null),[boxes,setBoxes]=useState<Box[]>([]),[selected,setSelected]=useState<number|null>(null),[filter,setFilter]=useState('all'),[order,setOrder]=useState<'horizontal'|'vertical'>('horizontal'),[autoNext,setAutoNext]=useState(true),[dirty,setDirty]=useState(false),[error,setError]=useState(''),[pending,setPending]=useState<Pending|null>(null),[completed,setCompleted]=useState(false),[zoom,setZoom]=useState(1),[view,setView]=useState({x:0,y:0}),[leftWidth,setLeftWidth]=useState(250),[rightWidth,setRightWidth]=useState(320)
 const [paletteRatio,setPaletteRatio]=useState(64)
 const [stageSize,setStageSize]=useState({width:0,height:0})
 const [maxZoom,setMaxZoom]=useState(8)
 const [createMode,setCreateMode]=useState(false)
 const [loading,setLoading]=useState<'list'|'image'|null>(null)
 const svg=useRef<SVGSVGElement>(null),history=useRef<Box[][]>([]),future=useRef<Box[][]>([]),boxesRef=useRef(boxes),detailRef=useRef(detail),dirtyRef=useRef(dirty),loadSeq=useRef(0),datasetSeq=useRef(0),drag=useRef<null|{kind:'move'|'resize'|'create'|'pan';idx:number;handle?:string;start:{x:number;y:number};pointer:{x:number;y:number};original:Box[];view:{x:number;y:number};moved:boolean;current:Box[]}>(null)
 const transitionTiming=useRef<TransitionTiming|null>(null)
 const finishTransitionTiming=(imageId:string)=>{
  const timing=transitionTiming.current
  if(!timing||timing.next_image_id!==imageId)return
  // The SVG image has loaded; allow a browser paint before reporting readiness.
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
   if(transitionTiming.current!==timing||detailRef.current?.id!==imageId)return
   transitionTiming.current=null
   const total_ms=performance.now()-timing.started
   const report={action:timing.action,image_id:timing.image_id,next_image_id:imageId,save_ms:timing.save_ms,status_ms:timing.status_ms,detail_ms:timing.detail_ms,display_ms:Math.max(0,total_ms-timing.save_ms-timing.status_ms-timing.detail_ms),total_ms}
   console.info('[editor timing]',report)
   void api('/api/editor/timing',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(report)}).catch(e=>console.warn('計測ログを送信できませんでした',e))
  }))
 }
 const stage=useRef<HTMLDivElement>(null)
 useEffect(()=>{boxesRef.current=boxes},[boxes]);useEffect(()=>{detailRef.current=detail},[detail]);useEffect(()=>{dirtyRef.current=dirty},[dirty])
 useLayoutEffect(()=>{const element=stage.current;if(!element)return;const measure=()=>{const {width,height}=element.getBoundingClientRect();setStageSize(previous=>previous.width===width&&previous.height===height?previous:{width,height})};measure();if(typeof ResizeObserver!=='undefined'){const observer=new ResizeObserver(measure);observer.observe(element);return()=>observer.disconnect()}window.addEventListener('resize',measure);return()=>window.removeEventListener('resize',measure)},[])
 const refresh=useCallback(async()=>{try{const result=await api<{folders:FolderNode;datasets:Dataset[];counts:Record<string,{reviewed:number;images:number}>}>('/api/editor/overview');setTree(result.folders);setDatasets(result.datasets);setCounts(result.counts)}catch(e){setError(String(e))}},[])
 useEffect(()=>{refresh()},[refresh])
 const loadImage=useCallback(async(row:ImageRow,idx:number)=>{const seq=++loadSeq.current;setLoading('image');setDetail(null);setSelected(null);setCreateMode(false);setIndex(idx);setCompleted(false);setZoom(1);setView({x:0,y:0});try{const d=await api<Detail>(`/api/editor/images/${row.id}`);if(seq!==loadSeq.current)return;const rect=stage.current?.getBoundingClientRect();const fitted=fitBoxes(d.annotations.boxes,d.width,d.height,rect?.width||d.width,rect?.height||d.height);setDetail(d);setBoxes(clone(d.annotations.boxes));boxesRef.current=clone(d.annotations.boxes);setZoom(fitted.zoom);setMaxZoom(Math.max(8,fitted.zoom));setView(fitted.view);setDirty(false);dirtyRef.current=false;history.current=[];future.current=[];setError(d.annotations.error||'')}catch(e){if(seq===loadSeq.current)setError(String(e))}finally{if(seq===loadSeq.current)setLoading(null)}},[])
 const chooseDataset=useCallback(async(d:Dataset,keepCandidates=false)=>{const seq=++datasetSeq.current;++loadSeq.current;setLoading('list');try{const rows=await api<ImageRow[]>(`/api/editor/datasets/${d.id}/images`);if(seq!==datasetSeq.current)return;setDataset(d);setImages(rows);if(!keepCandidates)setCandidates([]);setFilter('all');setError('');if(rows.length)await loadImage(rows[0],0);else{setDetail(null);setError('画像がありません');setLoading(null)}}catch(e){if(seq===datasetSeq.current){setError(String(e));setLoading(null)}}},[loadImage])
 const selectFolder=(path:string)=>{const opts=path==='.'?datasets:datasets.filter(d=>d.path===path||d.path.startsWith(path+'/')||path.startsWith(d.path+'/'));setSelectedPath(path);if(opts.length===1)requestAction({label:'フォルダー切替',run:()=>chooseDataset(opts[0])});else if(opts.length>1)requestAction({label:'フォルダー切替',run:async()=>{setCandidates(opts);await chooseDataset(opts[0],true)}});else{++datasetSeq.current;++loadSeq.current;setLoading(null);setCandidates([]);setDataset(null);setImages([]);setDetail(null);setError('このフォルダーには画像データセットがありません')}}
 const save=useCallback(async()=>{const d=detailRef.current;if(!d||!d.editable||d.annotations.error)throw new Error(d?.annotations.error||'保存できません');const result=await put<{boxes:Box[];version:string}>(`/api/images/${d.id}/annotations`,{boxes:boxesRef.current,version:d.annotations.version});const saved=clone(result.boxes);boxesRef.current=saved;setBoxes(saved);setDetail(prev=>prev?{...prev,annotations:{...prev.annotations,version:result.version,boxes:saved}}:prev);detailRef.current={...d,annotations:{...d.annotations,version:result.version,boxes:saved}};setDirty(false);dirtyRef.current=false;setImages(prev=>prev.map(r=>r.id===d.id?{...r,modified:true,bbox_count:saved.length,label_error:false}:r));setError('')},[])
 const requestAction=(p:Pending)=>{if(dirtyRef.current)setPending(p);else Promise.resolve(p.run()).catch(e=>setError(String(e)))}
 const navigate=(target:number)=>{
  if(target<0||target>=images.length)return
  requestAction({label:'画像切替',run:async()=>{
   const timing:TransitionTiming={action:target>index?'next':'previous',started:performance.now(),image_id:images[index].id,next_image_id:images[target].id,save_ms:0,status_ms:0,detail_ms:0}
   transitionTiming.current=timing
   await loadImage(images[target],target)
   timing.detail_ms=performance.now()-timing.started
  }})
 }
 const chooseFilter=(v:string)=>{requestAction({label:'絞り込み変更',run:async()=>{setFilter(v);if(v==='all')return;const first=images.findIndex(r=>v===r.status||v==='empty'&&r.bbox_count===0||v==='error'&&r.label_error||v==='modified'&&r.modified);if(first>=0&&first!==index)await loadImage(images[first],first)}})}
 const setStatus=async(status:string)=>{const d=detailRef.current;if(!d)return;await put(`/api/images/${d.id}/status`,{status});setDetail(prev=>prev?{...prev,status:{...prev.status,status}}:prev);setImages(prev=>prev.map(r=>r.id===d.id?{...r,status}:r));setCounts(prev=>dataset?{...prev,[dataset.id]:{images:images.length,reviewed:images.filter(r=>r.id===d.id?status==='reviewed':r.status==='reviewed').length}}:prev)}
 const markNext=async()=>{
  const timing:TransitionTiming={action:'review',started:performance.now(),image_id:detailRef.current?.id||'',next_image_id:images[index+1]?.id||'',save_ms:0,status_ms:0,detail_ms:0}
  transitionTiming.current=timing
  try{
   if(dirtyRef.current)await save()
   timing.save_ms=performance.now()-timing.started
   let start=performance.now()
   await setStatus('reviewed')
   timing.status_ms=performance.now()-start
   if(index<images.length-1){
    start=performance.now()
    await loadImage(images[index+1],index+1)
    timing.detail_ms=performance.now()-start
   }else{transitionTiming.current=null;setCompleted(true)}
  }catch(e){if(transitionTiming.current===timing)transitionTiming.current=null;throw e}
 }
 const hold=()=>requestAction({label:'保留に変更',run:()=>setStatus('held')})
 const commit=(next:Box[],before=boxesRef.current)=>{history.current.push(clone(before));future.current=[];boxesRef.current=clone(next);setBoxes(clone(next));setDirty(true);dirtyRef.current=true}
 const undo=()=>{if(!history.current.length)return;future.current.push(clone(boxesRef.current));const b=history.current.pop()!;boxesRef.current=b;setBoxes(clone(b));setDirty(true);dirtyRef.current=true}
 const redo=()=>{if(!future.current.length)return;history.current.push(clone(boxesRef.current));const b=future.current.pop()!;boxesRef.current=b;setBoxes(clone(b));setDirty(true);dirtyRef.current=true}
 const orderIds=useMemo(()=>ordered(boxes,order),[boxes,order]);const filtered=images.map((r,i)=>({r,i})).filter(({r})=>filter==='all'||filter===r.status||filter==='empty'&&r.bbox_count===0||filter==='error'&&r.label_error||filter==='modified'&&r.modified);const filterPos=filtered.findIndex(x=>x.i===index)+1;const navigateStep=(direction:number)=>{if(filter==='all'){navigate(index+direction);return}const here=filtered.findIndex(x=>x.i===index);const next=filtered[here+direction];if(next)navigate(next.i)}
 const point=(e:ReactPointerEvent|ReactWheelEvent)=>{const pt=svg.current!.createSVGPoint();pt.x=e.clientX;pt.y=e.clientY;const out=pt.matrixTransform(svg.current!.getScreenCTM()!.inverse());return {x:out.x,y:out.y}}
 const norm=(p:{x:number;y:number})=>({x:clamp(p.x/(detail?.width||1),0,1),y:clamp(p.y/(detail?.height||1),0,1)})
 const pointerDown=(e:ReactPointerEvent<SVGSVGElement>)=>{
  if(!detail)return
  const target=e.target as Element,raw=target.closest('[data-box]') as Element|null
  const handle=target.closest('[data-handle]')?.getAttribute('data-handle')||undefined,idx=raw?Number(raw.getAttribute('data-box')):-1
  const editable=detail.editable&&!detail.annotations.error
  const kind:'move'|'resize'|'create'|'pan'=e.button===0&&!e.altKey&&editable?(createMode?'create':idx>=0?(handle?'resize':'move'):'pan'):'pan'
  if(kind==='create')setSelected(null)
  else if(kind==='move'||kind==='resize')setSelected(idx)
  drag.current={kind,idx,handle,start:norm(point(e)),pointer:{x:e.clientX,y:e.clientY},original:clone(boxesRef.current),view:{...view},moved:false,current:clone(boxesRef.current)}
  svg.current?.setPointerCapture(e.pointerId)
  e.preventDefault()
 }
 const pointerMove=(e:ReactPointerEvent<SVGSVGElement>)=>{
  const a=drag.current;if(!a||!detail)return
  if(a.kind==='pan'){
   const rect=svg.current?.getBoundingClientRect();if(!rect?.width||!rect.height)return
   const visible=viewSize(detail.width,detail.height,stageSize.width,stageSize.height,zoom)
   const dx=(e.clientX-a.pointer.x)*visible.width/rect.width,dy=(e.clientY-a.pointer.y)*visible.height/rect.height
   if(Math.abs(e.clientX-a.pointer.x)+Math.abs(e.clientY-a.pointer.y)>1)a.moved=true
   setView(constrainView(a.view.x-dx,a.view.y-dy,detail.width,detail.height,visible.width,visible.height))
   return
  }
  const p=norm(point(e)),dx=p.x-a.start.x,dy=p.y-a.start.y
  if(Math.abs(dx)+Math.abs(dy)>0.001)a.moved=true
  if(a.kind==='create'){
   const x=Math.min(a.start.x,p.x),y=Math.min(a.start.y,p.y),w=Math.abs(dx),h=Math.abs(dy)
   if(w>0.002&&h>0.002){a.current=[...a.original,{class_id:0,x,y,w,h}];setBoxes(a.current)}
   else if(a.current.length>a.original.length){a.current=a.original;setBoxes(a.original)}
   return
  }
  const next=clone(a.original),b=next[a.idx];if(!b)return
  if(a.kind==='move'){b.x=clamp(b.x+dx,0,1-b.w);b.y=clamp(b.y+dy,0,1-b.h)}
  else{const minX=4/detail.width,minY=4/detail.height;let l=b.x,t=b.y,r=b.x+b.w,bot=b.y+b.h;if(a.handle?.includes('w'))l=clamp(l+dx,0,r-minX);if(a.handle?.includes('e'))r=clamp(r+dx,l+minX,1);if(a.handle?.includes('n'))t=clamp(t+dy,0,bot-minY);if(a.handle?.includes('s'))bot=clamp(bot+dy,t+minY,1);Object.assign(b,{x:l,y:t,w:r-l,h:bot-t})}
  a.current=next;setBoxes(next)
 }
 const pointerUp=(e:ReactPointerEvent<SVGSVGElement>)=>{const a=drag.current;if(!a)return;drag.current=null;try{svg.current?.releasePointerCapture(e.pointerId)}catch{}if(!a.moved)return;if(a.kind==='create'){if(a.current.length>a.original.length){commit(a.current,a.original);setSelected(a.current.length-1);setCreateMode(false)}}else if(a.kind!=='pan')commit(a.current,a.original)}
 const pointerCancel=(e:ReactPointerEvent<SVGSVGElement>)=>{const a=drag.current;drag.current=null;try{svg.current?.releasePointerCapture(e.pointerId)}catch{}if(a&&a.kind!=='pan')setBoxes(a.original)}
 const wheel=(e:ReactWheelEvent<SVGSVGElement>)=>{e.preventDefault();if(!detail)return;const z=clamp(zoom*(e.deltaY<0?1.12:1/1.12),1,maxZoom),p=point(e);const visible=viewSize(detail.width,detail.height,stageSize.width,stageSize.height,z);setView(v=>constrainView(p.x-(p.x-v.x)*zoom/z,p.y-(p.y-v.y)*zoom/z,detail.width,detail.height,visible.width,visible.height));setZoom(z)}
 useEffect(()=>{const onKey=(e:KeyboardEvent)=>{if(e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]'))return;if(pending)return;if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();e.shiftKey?redo():undo();return}if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='y'){e.preventDefault();redo();return}if(e.key==='Escape'){setCreateMode(false);setSelected(null);return}if(e.key==='Delete'&&selected!==null&&detail?.editable){e.preventDefault();commit(boxesRef.current.filter((_,i)=>i!==selected));setSelected(null);return}if(e.key==='Tab'&&boxesRef.current.length){e.preventDefault();const ids=ordered(boxesRef.current,order),p=ids.indexOf(selected??-1);setSelected(ids[(p+(e.shiftKey?-1:1)+ids.length)%ids.length]);return}if(e.key==='ArrowLeft'){e.preventDefault();navigateStep(-1)}if(e.key==='ArrowRight'){e.preventDefault();navigateStep(1)}};window.addEventListener('keydown',onKey);return()=>window.removeEventListener('keydown',onKey)})
 useEffect(()=>{const h=(e:BeforeUnloadEvent)=>{if(dirty){e.preventDefault();e.returnValue=''}};window.addEventListener('beforeunload',h);return()=>window.removeEventListener('beforeunload',h)},[dirty])
 useEffect(()=>{
  const list=document.querySelector<HTMLElement>('.annotation-list')
  const row=list?.querySelector<HTMLElement>('.annotation-row.selected')
  if(!list||!row)return
  const listRect=list.getBoundingClientRect(),rowRect=row.getBoundingClientRect()
  const visibleTop=listRect.top+28 // sticky table header
  if(rowRect.top<visibleTop)list.scrollTop+=rowRect.top-visibleTop
  else if(rowRect.bottom>listRect.bottom)list.scrollTop+=rowRect.bottom-listRect.bottom
 },[selected])
 const grouped=groupedClasses(detail?.classes||[])
 const visible=detail?viewSize(detail.width,detail.height,stageSize.width,stageSize.height,zoom):null
 const labelScale=visible&&stageSize.width?visible.width/stageSize.width:1/zoom // SVG units per screen pixel
 const boxLabels=detail&&visible?boxes.map((b,i)=>placeBoxLabel(boxes,i,detail.width,detail.height,boxLabelWidth(`${orderIds.indexOf(i)+1}: ${detail.classes[b.class_id]||'不正'}`)*labelScale,23*labelScale,{x:view.x,y:view.y,width:visible.width,height:visible.height})):[]
 const resizePalette=(e:ReactPointerEvent<HTMLDivElement>)=>{
  e.preventDefault()
  const inspector=e.currentTarget.parentElement,palette=inspector?.querySelector<HTMLElement>('.palette-panel')
  if(!inspector||!palette)return
  const height=inspector.getBoundingClientRect().height,startHeight=palette.getBoundingClientRect().height,startY=e.clientY
  if(!height)return
  const move=(event:PointerEvent)=>setPaletteRatio(clamp((startHeight+event.clientY-startY)/height*100,120/height*100,Math.max(120,height-116)/height*100))
  const stop=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',stop)}
  window.addEventListener('pointermove',move)
  window.addEventListener('pointerup',stop)
 }
 return <div className="app"><header className="topbar"><div className="brand">◈ <b>Mahjong Annotation Editor</b><span>LOCAL WORKSPACE</span></div><div className="top-right"><button onClick={()=>requestAction({label:'データ管理へ移動',run:onManage})}>データ管理</button>{dataset?.editable===false&&<span className="badge">閲覧専用</span>}<span className="dot"/>127.0.0.1</div></header><div className="workspace" style={{gridTemplateColumns:`${leftWidth}px 5px minmax(0,1fr) 5px ${rightWidth}px`}}><aside className="sidebar"><div className="panel-title">EXPLORER <button onClick={refresh} title="更新">↻</button></div><div className="tree">{tree&&<Tree node={tree} onSelect={selectFolder} selected={selectedPath} datasets={datasets} counts={counts}/>}</div><div className="sidebar-bottom"><div className="panel-title">データセット</div>{dataset?<><strong>{dataset.name}</strong><small>{dataset.path}</small></>:<small>左のフォルダーを選択</small>}{candidates.length>0&&<div className="candidates"><div>候補を選択</div>{candidates.map(d=><button key={d.id} onClick={()=>requestAction({label:'データセット切替',run:()=>chooseDataset(d)})}>{d.path} ({d.images}枚)</button>)}</div>}</div></aside><div className="splitter" onPointerDown={e=>{const start=e.clientX,old=leftWidth;const move=(v:PointerEvent)=>setLeftWidth(clamp(old+v.clientX-start,190,450));const up=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up)};window.addEventListener('pointermove',move);window.addEventListener('pointerup',up)}}/><main className="center"><div className="image-header"><div><div className="eyebrow">{dataset?.path||'データセットを選択'}</div><h1>{detail?.name||'画像を選択してください'}</h1></div><div className="image-meta"><span className="count">{images.length?index+1:0} / {images.length}</span><span className={'status status-'+(detail?.status.status||'unreviewed')}>{statusText(detail?.status.status||'unreviewed')}</span></div></div><div className="toolbar"><div className="filters">{[['all','すべて'],['unreviewed','未確認'],['provisional','仮アノテーション'],['unannotated','未アノテーション'],['reviewed','確認済み'],['held','保留'],['empty','BBox 0'],['error','読込エラー'],['modified','修正済み']].map(([v,t])=><button key={v} className={filter===v?'active':''} onClick={()=>chooseFilter(v)}>{t}</button>)}</div><span className="filter-count">{filter==='all'?`${images.length}枚`:`${filterPos||0} / ${filtered.length} 件`}</span></div><div className="stage" ref={stage} aria-busy={loading!==null}>{detail&&<svg ref={svg} className={createMode?'create-mode':undefined} viewBox={`${view.x} ${view.y} ${visible!.width} ${visible!.height}`} preserveAspectRatio="xMidYMid meet" onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerCancel} onWheel={wheel} onContextMenu={e=>e.preventDefault()}><image key={detail.id} href={`/api/editor/images/${detail.id}/file`} width={detail.width} height={detail.height} onLoad={()=>finishTransitionTiming(detail.id)} onError={()=>{transitionTiming.current=null}}/>{boxes.map((b,i)=><g key={i} data-box={i}><rect x={b.x*detail.width} y={b.y*detail.height} width={b.w*detail.width} height={b.h*detail.height} fill="transparent" stroke={selected===i?'#facc15':'#34d399'} strokeWidth={Math.max(2,3/zoom)} vectorEffect="non-scaling-stroke"/><rect x={boxLabels[i].x} y={boxLabels[i].y} width={boxLabels[i].width} height={boxLabels[i].height} fill={selected===i?'#eab308':'#059669'}/><text x={boxLabels[i].x+5*labelScale} y={boxLabels[i].y+17*labelScale} fontSize={16*labelScale} fontWeight="bold" fontFamily="Inter, 'Noto Sans JP', system-ui, sans-serif" fill="#081018" pointerEvents="none">{orderIds.indexOf(i)+1}: {detail.classes[b.class_id]||'不正'}</text></g>)}{selected!==null&&boxes[selected]&&<g data-box={selected} data-resize-handles="true">{['nw','n','ne','e','se','s','sw','w'].map(h=>{const b=boxes[selected],x=(b.x+(h.includes('w')?0:h.includes('e')?b.w:b.w/2))*detail.width,y=(b.y+(h.includes('n')?0:h.includes('s')?b.h:b.h/2))*detail.height;return <g key={h} data-handle={h} style={{cursor:createMode?'crosshair':`${h}-resize`}}><rect x={x-12*labelScale} y={y-12*labelScale} width={24*labelScale} height={24*labelScale} fill="transparent"/><rect x={x-5*labelScale} y={y-5*labelScale} width={10*labelScale} height={10*labelScale} fill="#facc15" stroke="#111827" strokeWidth={labelScale} pointerEvents="none"/></g>})}</g>}</svg>}{!detail&&<div className="empty-stage">{dataset?'画像を読み込んでいます…':'フォルダーを選択して作業を始めてください'}</div>}<div className="zoom-controls"><button className={createMode?'create-active':''} aria-pressed={createMode} disabled={!detail?.editable||!!detail.annotations.error} title={createMode?'BBOX作成を終了':'BBOX作成モード'} onClick={()=>setCreateMode(v=>!v)}>{createMode?'作成中':'＋ BBOX作成'}</button><button title="画面にフィット" onClick={()=>{if(!detail)return;const fitted=fitBoxes([],detail.width,detail.height,stageSize.width||detail.width,stageSize.height||detail.height);setZoom(1);setView(fitted.view)}}><Maximize size={16}/></button><button title="100%表示" onClick={()=>{if(!detail)return;const stageWidth=stageSize.width||detail.width,stageHeight=stageSize.height||detail.height;const fit=Math.min(stageWidth/detail.width,stageHeight/detail.height),z=Math.max(1,1/fit);const size=viewSize(detail.width,detail.height,stageWidth,stageHeight,z);setZoom(z);setMaxZoom(v=>Math.max(v,z));setView(constrainView((detail.width-size.width)/2,(detail.height-size.height)/2,detail.width,detail.height,size.width,size.height))}}><ZoomIn size={16}/></button><span>{Math.round(zoom*100)}%</span></div>{loading&&<div className="editor-loading" role="status"><span>{loading==='list'?'画像一覧を読み込み中…':'画像を読み込み中…'}</span><div className="editor-loading-track" role="progressbar" aria-label="画像の読み込み" aria-valuetext="読み込み中"><div className="editor-loading-bar"/></div></div>}</div><div className="navigation"><button disabled={filter==='all'?index===0||!images.length:filterPos<=1} onClick={()=>navigateStep(-1)}>← 前の画像</button><div>{index+1} / {images.length}{filter!=='all'&&<small>フィルター内 {filterPos||0} / {filtered.length}</small>}</div><button disabled={filter==='all'?index>=images.length-1||!images.length:filterPos<=0||filterPos>=filtered.length} onClick={()=>navigateStep(1)}>次の画像 →</button></div></main><div className="splitter" onPointerDown={e=>{const start=e.clientX,old=rightWidth;const move=(v:PointerEvent)=>setRightWidth(clamp(old+start-v.clientX,260,480));const up=()=>{window.removeEventListener('pointermove',move);window.removeEventListener('pointerup',up)};window.addEventListener('pointermove',move);window.addEventListener('pointerup',up)}}/><aside className="inspector"><div className="palette-panel" style={{height:`${paletteRatio}%`}}><div className="palette-head"><div><b>牌種を変更</b><small>{selected===null?'BBoxを選択してください':`選択中: ${selected+1}番`}</small></div><label><input type="checkbox" checked={autoNext} onChange={e=>setAutoNext(e.target.checked)}/>自動で次へ</label></div><div className="order-switch">並び順 <button className={order==='horizontal'?'active':''} onClick={()=>setOrder('horizontal')}>左右</button><button className={order==='vertical'?'active':''} onClick={()=>setOrder('vertical')}>上下</button></div><div className="palette">{Object.entries(grouped).map(([group,items])=><section key={group}><h3>{group}</h3><div className="tile-grid">{items.map(({name,id})=><button key={id} disabled={selected===null||!detail?.editable||!!detail.annotations.error} className={selected!==null&&boxes[selected]?.class_id===id?'active':''} title={name} onClick={()=>{if(selected===null)return;const b=clone(boxesRef.current);b[selected].class_id=id;commit(b);if(autoNext){const ids=ordered(b,order),pos=ids.indexOf(selected);setSelected(ids[(pos+1)%ids.length])}}}>{tileName(name)}</button>)}</div></section>)}</div></div><div className="inspector-splitter" role="separator" aria-label="牌種変更とアノテーションの高さを調整" aria-orientation="horizontal" tabIndex={0} onPointerDown={resizePalette} onKeyDown={e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();setPaletteRatio(v=>clamp(v+(e.key==='ArrowDown'?3:-3),0,100))}}}/><div className="annotation-panel"><div className="panel-title">アノテーション <span>{boxes.length}個</span></div><div className="annotation-list"><div className="table-head"><span>No</span><span>牌種</span><span>状態</span></div>{orderIds.map((id,n)=><button key={id} className={'annotation-row '+(selected===id?'selected':'')} onClick={()=>setSelected(id)}><span>{String(n+1).padStart(2,'0')}</span><strong>{detail?.classes[boxes[id].class_id]||'不正'}</strong><span>{detail?.classes[boxes[id].class_id]?'正常':'異常'}</span></button>)}</div></div></aside></div><footer className="footer"><div className="progress"><span>未確認 <b>{images.filter(r=>['unreviewed','provisional','unannotated'].includes(r.status)).length}</b></span><span>確認済み <b>{images.filter(r=>r.status==='reviewed').length}</b></span><span>保留 <b>{images.filter(r=>r.status==='held').length}</b></span>{dirty&&<em>● 未保存の変更</em>}</div><div className="actions"><button onClick={undo} disabled={!history.current.length} title="Undo"><RotateCcw size={16}/></button><button onClick={redo} disabled={!future.current.length} title="Redo"><RotateCw size={16}/></button><button onClick={hold} disabled={!detail?.editable}><Clock3 size={15}/> 保留</button><button onClick={()=>save().catch(e=>setError(String(e)))} disabled={!dirty||!detail?.editable||!!detail.annotations.error}><Save size={15}/> 保存</button><button className="primary" onClick={()=>markNext().catch(e=>setError(String(e)))} disabled={!detail?.editable||!!detail.annotations.error}><Check size={16}/> 確認済み・次へ</button></div></footer>{error&&<div className="error-toast"><span>{error}</span><button onClick={()=>setError('')}>×</button></div>}{completed&&<div className="overlay"><div className="dialog"><h2>このデータセットの最後の画像を確認しました</h2><p>作業状態は保存済みです。</p><button onClick={()=>setCompleted(false)}>閉じる</button></div></div>}{pending&&<div className="overlay"><div className="dialog"><h2>未保存の変更があります</h2><p>{pending.label}の前に、変更を保存するか破棄してください。</p><div className="dialog-actions"><button onClick={()=>setPending(null)}>キャンセル</button><button onClick={()=>{const p=pending;setPending(null);setDirty(false);dirtyRef.current=false;Promise.resolve(p.run()).catch(e=>setError(String(e)))}}>破棄して続行</button><button className="primary" onClick={async()=>{try{await save();const p=pending;setPending(null);await p.run()}catch(e){setError(String(e))}}}>保存して続行</button></div></div></div>}</div>
}
function App(){const [page,setPage]=useState<'editor'|'manager'>('editor');return page==='editor'?<EditorApp onManage={()=>setPage('manager')}/>:<Manager onEditor={()=>setPage('editor')}/>}
export default App
