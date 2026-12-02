import { app, BrowserWindow, shell, dialog, ipcMain, clipboard,Menu,Tray,nativeImage,net } from "electron";
import {readDesktopClipboardResources} from '../vendor/moki/desktop/clipboard-resources.js';
import {buildMediaContextMenuTemplate} from '../vendor/moki/desktop/media-context-menu.js';
import {buildAttachmentContextMenuTemplate} from '../vendor/moki/desktop/attachment-context-menu.js';
import { readFile } from 'node:fs/promises';
import {WhiteboardDocuments} from './whiteboard-documents.js';
import {WhiteboardOpenQueue,whiteboardPaths} from './whiteboard-open.js';
import {readWhiteboardTransferResource,restoreWhiteboardTransferResources} from '../vendor/moki/desktop/whiteboard-transfer-resources.js';
import type {DesktopWhiteboardTransferResource} from '../vendor/moki/shared/desktop-whiteboard-transfer-contract.js';
import {createApp} from '../server/app.js';
import {WhiteboardStore} from '../server/store.js';
import {ResourceCache,legacyResourcePath} from '../server/resource-cache.js';
import {DEVELOPER_CONTACT_URL,isAllowedExternalUrl} from '../shared/app-metadata.js';
import {APP_VERSION} from '../server/app-metadata.js';
import {APP_RELEASE_TAG} from '../shared/app-release.js';
import {DesktopUpdates} from './updates.js';
import {desktopCachePaths} from './runtime-paths.js';
import {DesktopSettings,AUTOSTART_ARGUMENT} from './settings.js';
import {DesktopLifecycle} from './lifecycle.js';
import {DesktopDataLocation} from './data-location.js';
import {WindowSaves} from './window-saves.js';
import {boardWindowId,boardWindowPath} from './board-windows.js';
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
let server: Awaited<ReturnType<typeof createApp>> | undefined;
let store: WhiteboardStore | undefined;
let resourceCache:ResourceCache|undefined;
let dataLocation:DesktopDataLocation|undefined;
let migrationWindow:BrowserWindow|undefined;
let relaunchAfterQuit=false;
let migrationErrorShown=false;
let documents:WhiteboardDocuments|undefined;
let activeWindow: BrowserWindow | undefined;
const windows=new Set<BrowserWindow>(),claims=new Map<BrowserWindow,string>();
const boardOpenings=new Map<string,Promise<BrowserWindow>>(),closing=new Map<BrowserWindow,Promise<void>>(),approvedClose=new Set<BrowserWindow>();
let fileTarget:BrowserWindow|undefined;
const windowSaves=new WindowSaves<BrowserWindow>(async win=>{
 if(win.isDestroyed()||win.webContents.isLoadingMainFrame())return;
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{await Promise.race([win.webContents.executeJavaScript('(async()=>{await window.mokiBeforeQuit?.();})()'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(win.getTitle()+'：白板保存超时，请稍后重试')),40000);})]);}
 finally{clearTimeout(timer);}
});
const liveWindows=()=>[...windows].filter(win=>!win.isDestroyed());
function revealWindow(win:BrowserWindow){if(win.isDestroyed())return;if(win.isMinimized())win.restore();win.show();win.focus();activeWindow=win;}
async function cancelWindowClose(win:BrowserWindow){if(!win.isDestroyed())await win.webContents.executeJavaScript('window.mokiCancelClose?.()').catch(()=>{});}

let desktopSettings:DesktopSettings|undefined;
let updates:DesktopUpdates|undefined;
let tray:Tray|undefined;
let openingWindow:Promise<void>|undefined;
const lifecycle=new DesktopLifecycle({
 canHide:()=>Boolean(tray&&!tray.isDestroyed()&&desktopSettings?.closeToTray),
 hide:()=>activeWindow?.hide(),
 prepare:async()=>{
  const all=liveWindows();try{await windowSaves.prepareAll(all);}catch(error){await Promise.allSettled(all.map(cancelWindowClose));const failed=(error as {windows?:BrowserWindow[]}).windows?.[0];if(failed)revealWindow(failed);throw error;}
 },
 stop:async()=>{try{await updates?.dispose();await server?.close();}finally{store?.close();tray?.destroy();}},
 exit:()=>{if(relaunchAfterQuit)app.relaunch();app.exit(Number(process.exitCode??0));},
 failed:error=>{relaunchAfterQuit=false;console.error('退出前保存失败：',error);if(process.env.MOKI_WHITEBOARD_SMOKE==='1'){app.exit(1);return;}void openWindow();dialog.showErrorBox('白板尚未保存，未退出',String(error));}
});
const pendingWhiteboards = new WhiteboardOpenQueue(()=>{
 const win=activeWindow&&!activeWindow.isDestroyed()?activeWindow:liveWindows()[0];
 if(win){fileTarget=win;win.webContents.send('moki:file-pending');}
});
pendingWhiteboards.add(whiteboardPaths(process.argv));
const resourceRoot = () => resourceCache?.path??join(process.env.MOKI_WHITEBOARD_DATA ? dirname(process.env.MOKI_WHITEBOARD_DATA) : (app.isPackaged ? app.getPath('userData') : join(process.cwd(),'data')), 'resources');
let localOrigin = 'http://127.0.0.1:4321';
function installDesktopBridge(){
 const requireLocal=(event:Electron.IpcMainInvokeEvent)=>{const win=BrowserWindow.fromWebContents(event.sender);if(!win||!windows.has(win)||!event.senderFrame?.url.startsWith(localOrigin+'/')||event.senderFrame.parent)throw new Error('无效桌面调用来源');return win;};
 const handle=(name:string,fn:(...args:any[])=>unknown)=>ipcMain.handle(name,(event,...args)=>{requireLocal(event);return fn(...args);});
 const handleWindow=(name:string,fn:(win:BrowserWindow,...args:any[])=>unknown)=>ipcMain.handle(name,(event,...args)=>fn(requireLocal(event),...args));
 handleWindow('moki:window-board',(win,id:unknown,detach=false)=>openBoardWindow(id,win,detach===true));
 handleWindow('moki:window-focus-board',async(win,id:unknown)=>{const path=boardWindowPath(id);await boardOpenings.get(String(id));const existing=findBoardWindow(String(id),win);if(existing){revealWindow(existing);return true;}claims.set(win,boardWindowId(localOrigin+path,localOrigin)!);return false;});
 handle('moki:desktop-get',()=>desktopSettings!.get());
 handle('moki:desktop-set',(input:unknown)=>desktopSettings!.set(input));
 handle('moki:desktop-quit',()=>{setImmediate(()=>void lifecycle.quit());});
 handle('moki:update-get',()=>updates!.get());
 handle('moki:update-check',()=>updates!.check());
 handle('moki:update-download',()=>updates!.download());
 handle('moki:update-reveal',()=>updates!.reveal());
 handle('moki:cache-get',()=>{if(!resourceCache)throw new Error('当前连接不是独立客户端本地服务');return resourceCache.info();});
 handle('moki:cache-set',(path:unknown)=>{if(dataLocation?.get().pendingPath)throw new Error('已安排整体数据迁移，请完成或取消后再修改素材缓存路径');if(!resourceCache)throw new Error('当前连接不是独立客户端本地服务');if(path!==null&&typeof path!=='string')throw new Error('素材路径无效');return resourceCache.schedule(path);});
 handle('moki:data-get',()=>dataLocation!.get());
 handle('moki:data-set',(path:unknown)=>{if(typeof path!=='string')throw new Error('数据路径无效');return dataLocation!.schedule(path,resourceCache?.path);});
 handle('moki:data-cancel',()=>dataLocation!.cancel());
 handle('moki:data-restart',async()=>{
  if(!dataLocation?.get().canChange||!dataLocation.get().pendingPath)throw new Error('请先选择并保存新的数据位置');
  relaunchAfterQuit=true;await lifecycle.quit();
  if(!lifecycle.exiting)throw new Error('白板尚未保存，未重启或迁移。请保存后重试。');
 });
 handleWindow('moki:select-file',async win=>{const result=await dialog.showOpenDialog(win,{properties:['openFile']});return result.canceled?null:result.filePaths[0]??null;});
 handleWindow('moki:select-folder',async win=>{const result=await dialog.showOpenDialog(win,{properties:['openDirectory']});return result.canceled?null:result.filePaths[0]??null;});
 handleWindow('moki:save-path',async(win,name:string)=>{const result=await dialog.showSaveDialog(win,{defaultPath:String(name)});return result.canceled?null:result.filePath??null;});
 handle('moki:open-path',async(path:string)=>!(await shell.openPath(String(path))));
 handle('moki:open-url',async(value:string)=>{if(!isAllowedExternalUrl(value))return false;await shell.openExternal(new URL(value).href);return true;});
 handle('moki:copy-text',async(text:string)=>{await clipboard.writeText(String(text));return true;});
 handle('moki:clipboard-resources',async()=>{
  const text=await clipboard.readText(),formats=new Map<string,Buffer>();
  for(const item of await clipboard.read())for(const type of item.types){const raw=/format="([^"]+)"/i.exec(type)?.[1]??type;if(!/^(?:cf_hdrop|filenamew?|text\/uri-list)$/i.test(raw))continue;try{const value=await item.getType(type);if(value instanceof Blob&&value.size<=4*1024*1024)formats.set(raw,Buffer.from(await value.arrayBuffer()));}catch{}}
  return readDesktopClipboardResources({availableFormats:()=>[...formats.keys()],read:name=>formats.get(name)?.toString('utf8')??'',readBuffer:name=>formats.get(name)??Buffer.alloc(0),readText:()=>text});
 });
 const contextMenu=(win:BrowserWindow,template:(settle:(action:any)=>void)=>Electron.MenuItemConstructorOptions[])=>new Promise(resolve=>{let settled=false;const settle=(action:unknown)=>{if(!settled){settled=true;resolve(action);}};const items=template(settle);if(!items.length||win.isDestroyed()){settle(null);return;}Menu.buildFromTemplate(items).popup({window:win,callback:()=>settle(null)});});
 handleWindow('moki:media-menu',(win,input:Record<string,unknown>)=>contextMenu(win,settle=>buildMediaContextMenuTemplate({canCopyFrame:input?.canCopyFrame===true,hasPath:input?.hasPath===true,canOpen:input?.canOpen===true},settle)));
 handleWindow('moki:attachment-menu',(win,input:Record<string,unknown>)=>contextMenu(win,settle=>buildAttachmentContextMenuTemplate({canOpenDefault:input?.canOpenDefault===true,canOpenLibrary:input?.canOpenLibrary===true,canSaveAs:input?.canSaveAs===true,canReveal:input?.canReveal===true},settle)));
 handleWindow('moki:capture',async(win,rect:{x:number;y:number;width:number;height:number})=>{if(win.isDestroyed()||![rect.x,rect.y,rect.width,rect.height].every(Number.isFinite)||rect.width<1||rect.height<1)return null;return (await win.webContents.capturePage({x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height)})).toDataURL();});
 handle('moki:read-resource',(input:{source:string;name?:string})=>readWhiteboardTransferResource(input));
 handle('moki:restore-resources',(resources:DesktopWhiteboardTransferResource[])=>restoreWhiteboardTransferResources(resourceRoot(),resources));
 const ownsPending=(win:BrowserWindow)=>{if(!pendingWhiteboards.pending)return false;if(!fileTarget||fileTarget.isDestroyed())fileTarget=activeWindow&&!activeWindow.isDestroyed()?activeWindow:win;return fileTarget===win;};
 handleWindow('moki:file-pending',win=>ownsPending(win));
 const requireDocuments=()=>{if(!documents)throw new Error('直接文件编辑需要使用客户端本地服务');return documents;};
 handleWindow('moki:file-consume',async win=>{if(!ownsPending(win))return null;const path=pendingWhiteboards.take();if(!pendingWhiteboards.pending)fileTarget=undefined;if(!path)return null;try{return await requireDocuments().read(path);}catch(error){return {name:path,error:String(error)};}});
 handle('moki:document-read',(path:string)=>requireDocuments().read(path));
 handle('moki:document-bind',(token:string,boardId:string,expectedVersion:number)=>requireDocuments().bind(token,boardId,expectedVersion));
 handle('moki:document-info',(boardId:string)=>requireDocuments().info(boardId));
 handle('moki:document-save',(boardId:string,onlyIfDirty=false)=>requireDocuments().save(boardId,onlyIfDirty));
 handleWindow('moki:document-save-as',async(win,boardId:string)=>{const board=store!.get(boardId);const result=await dialog.showSaveDialog(win,{defaultPath:board.title.replace(/[<>:"/\\|?*\x00-\x1f]/gu,'_')+'.moki',filters:[{name:'MOKI 白板',extensions:['moki']}]});return result.canceled||!result.filePath?null:requireDocuments().saveAs(boardId,result.filePath);});
}
if (process.env.MOKI_WHITEBOARD_SMOKE === "1") app.disableHardwareAcceleration();
if(process.env.MOKI_WHITEBOARD_PROFILE)app.setPath('userData',process.env.MOKI_WHITEBOARD_PROFILE);
else if(app.isPackaged)app.setPath('userData',join(app.getPath('appData'),'moki-whiteboard'));
app.setAppUserModelId('com.moki.whiteboard');
const primary=app.requestSingleInstanceLock();if(!primary)app.quit();
app.on('second-instance',(_event,args)=>{
 pendingWhiteboards.add(whiteboardPaths(args));
 if(!args.includes(AUTOSTART_ARGUMENT)||whiteboardPaths(args).length)void openWindow().catch(showWindowError);
});
app.on('open-file',(event,path)=>{event.preventDefault();pendingWhiteboards.add([path]);if(app.isReady())void openWindow().catch(showWindowError);});

function showWindowError(error:unknown){console.error(error);dialog.showErrorBox('MOKI 白板打开失败',String(error));}
function iconRoot(){return app.isPackaged?join(app.getAppPath()+'.unpacked','dist/web'):join(here,'../web');}
function createTray(){
 try{
  const image=nativeImage.createFromPath(join(iconRoot(),'moki-whiteboard-icon.png')).resize({width:process.platform==='darwin'?18:20,height:process.platform==='darwin'?18:20});
  if(image.isEmpty())throw new Error('托盘图标无法读取');
  tray=new Tray(image);tray.setToolTip('MOKI 白板');
  const show=()=>void openWindow().catch(showWindowError);
  updateTrayMenu();
  tray.on('double-click',show);tray.on('click',()=>{if(process.platform!=='darwin')show();});
  desktopSettings!.trayAvailable=true;
 }catch(error){tray?.destroy();tray=undefined;desktopSettings!.trayError='托盘启动失败：'+String(error);console.error(desktopSettings!.trayError);}
}
function openWindow(show=true):Promise<void>{
 const reveal=()=>{if(activeWindow&&!activeWindow.isDestroyed()){if(activeWindow.isMinimized())activeWindow.restore();activeWindow.show();activeWindow.focus();}};
 if(activeWindow&&!activeWindow.isDestroyed()){if(show)reveal();return Promise.resolve();}
 if(openingWindow)return openingWindow.then(()=>{if(show)reveal();});
 openingWindow=createWindow(show).then(()=>{}).finally(()=>{openingWindow=undefined;});return openingWindow;
}

function findBoardWindow(id:string,except?:BrowserWindow){return liveWindows().find(win=>win!==except&&(claims.get(win)??boardWindowId(win.webContents.getURL(),localOrigin))===id);}
async function openBoardWindow(input:unknown,source:BrowserWindow,detach:boolean){
 const path=boardWindowPath(input),id=String(input);if(lifecycle.quitting)throw new Error('应用正在保存并退出，请稍后重试');
 if(store)store.get(id);else if(!(await fetch(localOrigin+'/api/boards/'+encodeURIComponent(id))).ok)throw new Error('白板不存在');
 const pending=boardOpenings.get(id);if(pending){revealWindow(await pending);return;}
 const moving=detach&&boardWindowId(source.webContents.getURL(),localOrigin)===id;
 const existing=findBoardWindow(id,moving?source:undefined);if(existing){revealWindow(existing);return;}
 const opening=createWindow(true,path);boardOpenings.set(id,opening);
 try{revealWindow(await opening);}finally{if(boardOpenings.get(id)===opening)boardOpenings.delete(id);}
}
function updateTrayMenu(){
 if(!tray||tray.isDestroyed())return;
 const items=liveWindows().map(win=>({label:(win.getTitle()||'MOKI 白板').slice(0,100)+(win.isVisible()?'':'（已隐藏）'),click:()=>revealWindow(win)}));
 tray.setContextMenu(Menu.buildFromTemplate([{label:'打开 MOKI 白板',click:()=>void openWindow().catch(showWindowError)},...(items.length?[{label:'已打开的窗口',submenu:items}]:[]),{type:'separator'},{label:'退出 MOKI 白板',click:()=>void lifecycle.quit()}]));
}
function closeWindow(win:BrowserWindow,event:Electron.Event){
 if(lifecycle.exiting||approvedClose.delete(win))return;
 if(lifecycle.quitting){event.preventDefault();void lifecycle.quit();return;}
 if(tray&&!tray.isDestroyed()&&desktopSettings?.closeToTray){event.preventDefault();win.hide();updateTrayMenu();return;}
 if(liveWindows().length<=1){lifecycle.close(event);return;}
 event.preventDefault();if(closing.has(win))return;
 const operation=windowSaves.prepare(win).then(()=>{if(!win.isDestroyed()){approvedClose.add(win);win.close();}}).catch(error=>{if(!win.isDestroyed()){revealWindow(win);void cancelWindowClose(win);}dialog.showErrorBox('白板尚未保存，窗口已保留',String(error));}).finally(()=>closing.delete(win));closing.set(win,operation);
}

async function waitForServer(url: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try { if ((await fetch(url)).ok) return; } catch { /* wait for local API */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("MOKI 白板本地服务启动超时");
}

async function createWindow(show:boolean,path='/') {
  if (!process.env.MOKI_WHITEBOARD_EXTERNAL_SERVER && !server) {
    if(dataLocation!.get().pendingPath){
     migrationWindow=new BrowserWindow({width:440,height:210,resizable:false,minimizable:false,maximizable:false,title:'正在迁移白板数据',webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
     migrationWindow.on('close',event=>event.preventDefault());
     await migrationWindow.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent('<!doctype html><meta charset="utf-8"><style>body{font:14px/1.8 system-ui;background:#f4f5fa;color:#30364d;padding:20px}h3{color:#625bc5} @media(prefers-color-scheme:dark){body{background:#1b2030;color:#e8e8f2}}</style><h3>正在迁移白板数据…</h3><p>正在复制并校验数据库和素材，请保持应用打开。原位置的数据会保留。</p>'));
     await dataLocation!.activate(value=>{if(!migrationWindow?.isDestroyed()){const ratio=value.totalBytes?Math.min(1,value.completedBytes/value.totalBytes):0;migrationWindow?.setProgressBar(ratio||2);migrationWindow?.setTitle('正在迁移白板数据 · '+Math.round(ratio*100)+'%');}});
    }
    const dataPath = dataLocation!.dataPath;
    store=new WhiteboardStore(dataPath);
    documents=new WhiteboardDocuments(store);
    const paths=desktopCachePaths(process.platform,process.execPath,app.getPath('userData'));
    const defaultMaterials=dataLocation!.get().path!==dataLocation!.get().defaultPath?join(dataLocation!.get().path,'resources'):app.isPackaged&&!process.env.MOKI_WHITEBOARD_DATA?paths.defaultPath:legacyResourcePath(store);
    resourceCache=new ResourceCache(store,defaultMaterials,app.isPackaged?paths.installPath:undefined);
    try{resourceCache.activate();}catch(error){resourceCache.error='素材目录初始化或迁移失败，继续使用原目录：'+String(error);}
    const runtimeRoot=app.isPackaged?join(app.getAppPath()+'.unpacked','dist'):join(here,'..');
    server=await createApp({store,resourceCache,webRoot:join(runtimeRoot,'web'),mcpRuntime:{command:process.execPath,env:{ELECTRON_RUN_AS_NODE:'1'},entryPath:join(runtimeRoot,'mcp/server.js')}});
    const port=Number(process.env.MOKI_WHITEBOARD_PORT??4322);
    try{localOrigin=await server.listen({host:'127.0.0.1',port});}
    catch(error){if((error as NodeJS.ErrnoException).code!=='EADDRINUSE')throw error;localOrigin=await server.listen({host:'127.0.0.1',port:0});}
  }
  await waitForServer(`${localOrigin}/api/health`);
  const win = new BrowserWindow({ show:false,width: 1440, height: 900, minWidth: 760, minHeight: 560, backgroundColor: "#f2f1f7", title: "MOKI 白板",icon:join(iconRoot(),'moki-whiteboard-icon.png'), webPreferences: { contextIsolation: true, sandbox: true, preload:join(here,'preload.cjs') } });
  windows.add(win);activeWindow=win;const initialBoard=boardWindowId(localOrigin+path,localOrigin);if(initialBoard)claims.set(win,initialBoard);
  migrationWindow?.destroy();migrationWindow=undefined;
  win.on('focus',()=>{activeWindow=win;updateTrayMenu();});
  win.on('page-title-updated',()=>setImmediate(updateTrayMenu));
  const navigated=()=>{claims.delete(win);updateTrayMenu();};win.webContents.on('did-navigate-in-page',navigated);win.webContents.on('did-finish-load',navigated);
  win.on('close',event=>closeWindow(win,event));
  win.on('query-session-end',()=>{lifecycle.exiting=true;});
  win.on('closed',()=>{windows.delete(win);claims.delete(win);approvedClose.delete(win);if(activeWindow===win)activeWindow=liveWindows().at(-1);if(fileTarget===win){fileTarget=undefined;if(pendingWhiteboards.pending)pendingWhiteboards.add([]);}updateTrayMenu();});
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(({ url }) => { if(isAllowedExternalUrl(url))void shell.openExternal(url); return { action: "deny" }; });
  try{await win.loadURL(localOrigin+path);}catch(error){windows.delete(win);claims.delete(win);win.destroy();throw error;}
  if(show)win.show();
  if (process.env.MOKI_WHITEBOARD_SMOKE === "1" && path==='/') {
    let result = { title: "", shell: false };
    for (let attempt = 0; attempt < 50 && !result.shell; attempt += 1) {
      result = await win.webContents.executeJavaScript(`({ title: document.title, shell: document.querySelector('.manager-shell, .app-shell') !== null })`) as { title: string; shell: boolean };
      if (!result.shell) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const bridge=await win.webContents.executeJavaScript(`({preload:typeof window.mokiDesktop?.getPathForFile==='function',portable:typeof window.mokiDesktop?.whiteboardFiles?.restoreResources==='function',nativeMenu:typeof window.mokiDesktop?.showMediaContextMenu==='function'})`);
    let fileOpenSmoke:Record<string,unknown>|undefined;
    if(process.env.MOKI_WHITEBOARD_SMOKE_FILES){
      if(!process.env.MOKI_WHITEBOARD_DATA||!store)throw new Error('File smoke requires an isolated local database');
      const request=JSON.parse(process.env.MOKI_WHITEBOARD_SMOKE_FILES) as {initialTitle:string;runtimePaths:string[];lastTitle:string;pageCount:number;shapeCount:number};
      const waitForBoard=async(title:string)=>{
        for(let i=0;i<100;i++){
          const board=store!.list().find(board=>board.title===title);
          const target=board?liveWindows().find(candidate=>candidate.webContents.getURL().endsWith('/board/'+board.id)):undefined;
          if(board&&target&&await target.webContents.executeJavaScript(`Boolean(document.querySelector('canvas.native-whiteboard-canvas'))`))return store!.get(board.id);
          await new Promise(resolve=>setTimeout(resolve,100));
        }
        throw new Error('File open smoke timeout: '+title);
      };
      const initial=await waitForBoard(request.initialTitle);
      const records=Object.values(initial.snapshot.document.store);
      if(records.filter(record=>record.typeName==='page').length!==request.pageCount||records.filter(record=>record.typeName==='shape').length!==request.shapeCount)throw new Error('Imported content missing');
      const folder=records.find(record=>record.typeName==='shape'&&record.type==='resource') as {props?:{localPath?:string}}|undefined;
      if(!folder?.props?.localPath||!(await readFile(join(folder.props.localPath,'nested','keep.txt'),'utf8')).includes('portable-folder'))throw new Error('Mapped folder not restored');
      const editAndSave=async(marker:string,shortcut:boolean)=>{
        const pageId=Object.values(store!.get(initial.id).snapshot.document.store).find(record=>record.typeName==='page')!.id;
        const response=await fetch(`${localOrigin}/api/boards/${initial.id}/elements`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pageId,elements:[{kind:'text',text:marker}]})});
        if(!response.ok)throw new Error('Document smoke edit failed');
        await win.webContents.executeJavaScript(shortcut?`window.dispatchEvent(new KeyboardEvent('keydown',{key:'s',${process.platform==='darwin'?'metaKey':'ctrlKey'}:true,bubbles:true,cancelable:true}))`:`document.querySelector('[aria-label="立即保存白板"]').click()`);
        for(let i=0;i<100;i++){if(documents!.info(initial.id)?.dirty===false)return;await new Promise(resolve=>setTimeout(resolve,100));}
        throw new Error('Original document was not saved: '+marker);
      };
      await editAndSave('文件按钮保存验收',false);
      await editAndSave('文件快捷键保存验收',true);
      const reopened=await documents!.read(documents!.info(initial.id)!.path);
      if(reopened.boardId!==initial.id)throw new Error('Reopening created a duplicate document');
      pendingWhiteboards.add(request.runtimePaths);
      await waitForBoard(request.lastTitle);
      fileOpenSmoke={startup:true,runtimeNotification:true,pageCount:request.pageCount,shapeCount:request.shapeCount,mappedFolderRestored:true,buttonWriteBack:true,shortcutWriteBack:true,reopenSameBoard:true,queueDrained:!pendingWhiteboards.pending,boardCount:store.list().length,multipleWindows:liveWindows().length===2&&boardWindowId(win.webContents.getURL(),localOrigin)===initial.id};
    }
    let settingsSmoke:Record<string,unknown>|undefined;
    if(process.env.MOKI_WHITEBOARD_SMOKE_SETTINGS==='1'){
      if(!process.env.MOKI_WHITEBOARD_DATA)throw new Error('Settings smoke requires an isolated data path');
      const pending=join(dirname(process.env.MOKI_WHITEBOARD_DATA),'custom-material-smoke');
      settingsSmoke=await win.webContents.executeJavaScript(`(async()=>{
        const wait=async check=>{for(let i=0;i<50;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,100));}throw new Error('Settings UI timeout');};
        const initial=await window.mokiDesktop.resourceCache.get();
        const scheduled=await window.mokiDesktop.resourceCache.set(${JSON.stringify(pending)});
        document.querySelector('[aria-label="设置"]').click();
        await wait(()=>document.querySelector('#settings-tab-cache'));
        await wait(()=>document.querySelector('.settings-about')?.textContent.includes(${JSON.stringify('v'+APP_VERSION)}));
        if(document.querySelector('.settings-about a')?.getAttribute('href')!==${JSON.stringify(DEVELOPER_CONTACT_URL)})throw new Error('Developer contact link is invalid');
        const tabs=document.querySelectorAll('.settings-tabs [role="tab"]').length;
        document.querySelector('#settings-tab-general').click();
        await wait(()=>document.querySelector('[aria-label="关闭窗口后在托盘运行"]'));
        const desktop=await window.mokiDesktop.desktopSettings.get();
        if(!desktop.trayAvailable)throw new Error('Tray unavailable: '+desktop.trayError);
        document.querySelector('#settings-tab-appearance').click();
        await wait(()=>document.querySelector('.settings-theme-options'));
        document.querySelector('.settings-theme-options [data-theme-mode="dark"]').click();
        await wait(()=>document.documentElement.dataset.colorScheme==='dark');
        document.querySelector('.settings-theme-options [data-theme-mode="system"]').click();
        await wait(()=>localStorage.getItem('moki-whiteboard-theme')==='system');
        document.querySelector('#settings-tab-cache').click();
        await wait(()=>document.querySelector('#material-cache-path')?.value===${JSON.stringify(pending)});
        const location=await window.mokiDesktop.dataLocation.get();
        await wait(()=>document.querySelector('#whiteboard-data-path')?.value===location.path);
        if(location.dataPath!==${JSON.stringify(dataLocation?.dataPath)}||location.canChange!==false)throw new Error('Data location bridge or override state mismatch');
        document.querySelector('#settings-tab-mcp').click();
        await wait(()=>document.querySelector('[aria-label="MCP 连接方式"]'));
        document.querySelector('.mcp-config-details').open=true;
        await wait(()=>document.querySelector('.native-settings-modal pre')?.textContent.includes('moki-whiteboard'));
        if(!Array.from(document.querySelectorAll('button')).some(button=>button.textContent==='复制 Agent 接入说明'))throw new Error('Agent onboarding action missing');
        document.querySelector('[aria-label="关闭设置"]').click();
        await wait(()=>!document.querySelector('.native-settings-modal'));
        const updateState=await window.mokiDesktop.clientUpdates.get();
        if(updateState.currentTag!==${JSON.stringify(APP_RELEASE_TAG)})throw new Error('Update package revision mismatch');
        return {tabs,about:true,appVersion:${JSON.stringify(APP_VERSION)},releaseTag:updateState.currentTag,updaterBridge:true,themeChanged:true,mcpConfig:true,agentInstructions:true,desktopSettings:true,dataLocation:true,cacheBridge:true,cachePath:initial.path,pendingPath:scheduled.pendingPath,activePathUnchanged:initial.path===scheduled.path};
      })()`);
      if(settingsSmoke?.tabs!==4||settingsSmoke?.activePathUnchanged!==true)throw new Error('Unified settings smoke failed');
    }
    let native=false;
    if(process.env.MOKI_WHITEBOARD_SMOKE_BOARD==='default')process.env.MOKI_WHITEBOARD_SMOKE_BOARD=store?.get().id;
    if(process.env.MOKI_WHITEBOARD_SMOKE_BOARD){await win.loadURL(`${localOrigin}/board/${encodeURIComponent(process.env.MOKI_WHITEBOARD_SMOKE_BOARD)}`);for(let attempt=0;attempt<50&&!native;attempt++){native=await win.webContents.executeJavaScript(`Boolean(document.querySelector('canvas.native-whiteboard-canvas')&&document.querySelector('[aria-label="插入思维导图"]'))`);if(!native)await new Promise(resolve=>setTimeout(resolve,100));}}
    const config=await (await fetch(`${localOrigin}/api/config`)).json() as {dataPath:string;mcpCommand:string;mcpEntryPath:string;mcpEnv:Record<string,string>};
    let lifecycleSmoke:Record<string,unknown>|undefined;
    if(desktopSettings?.trayAvailable){
      const previous=desktopSettings.closeToTray;desktopSettings.closeToTray=true;
      win.close();if(win.isDestroyed()||win.isVisible())throw new Error('Close did not retain hidden window');
      if(!(await fetch(`${localOrigin}/api/health`)).ok)throw new Error('Background service stopped');
      revealWindow(win);if(!win.isVisible()||activeWindow!==win)throw new Error('Tray restore did not reuse window');
      desktopSettings.closeToTray=previous;
      lifecycleSmoke={trayCreated:true,closeToTray:true,backgroundService:true,restoreSameWindow:true};
    }
    process.stdout.write(`${JSON.stringify({ ...result,...bridge,native,settingsSmoke,fileOpenSmoke,lifecycleSmoke,url: win.webContents.getURL(),dataPath:config.dataPath,mcpCommand:config.mcpCommand,mcpEntryPath:config.mcpEntryPath,mcpEnv:config.mcpEnv })}\n`);
    const failed=!result.shell||!bridge.preload||!bridge.portable||(process.env.MOKI_WHITEBOARD_SMOKE_BOARD&&!native);
    setTimeout(() => {process.exitCode=failed?1:0;app.quit();}, 250);
  }
  if(dataLocation?.error&&!migrationErrorShown){migrationErrorShown=true;dialog.showErrorBox('白板数据迁移未完成',dataLocation.error+'\n请在设置 → 数据与素材中取消迁移，或重新选择空文件夹。');}
  updateTrayMenu();return win;
}

if(primary)app.whenReady().then(async () => {
  const defaultDataPath=process.env.MOKI_WHITEBOARD_DATA??(app.isPackaged?join(app.getPath('userData'),'moki-whiteboard.db'):join(process.cwd(),'data','moki-whiteboard.db'));
  dataLocation=new DesktopDataLocation({configPath:join(app.getPath('userData'),'data-location.json'),defaultDataPath,
   ...(app.isPackaged?{installPath:desktopCachePaths(process.platform,process.execPath,app.getPath('userData')).installPath}:{}),
   ...(process.env.MOKI_WHITEBOARD_EXTERNAL_SERVER?{disabledReason:'当前由外部服务管理数据，请在服务端修改数据位置。'}:process.env.MOKI_WHITEBOARD_DATA?{disabledReason:'数据路径由 MOKI_WHITEBOARD_DATA 环境变量指定，请在启动配置中管理这一位置。'}:{})});
  desktopSettings=new DesktopSettings(join(app.getPath('userData'),'desktop-settings.json'),app,process.platform,app.isPackaged,process.execPath);
  updates=new DesktopUpdates({currentTag:APP_RELEASE_TAG,platform:process.platform,arch:process.arch,enabled:app.isPackaged,
   fetch:(url,init)=>net.fetch(url,init),
   chooseFile:async name=>{const options={title:'下载 MOKI 白板更新',defaultPath:join(app.getPath('downloads'),name)};const win=activeWindow&&!activeWindow.isDestroyed()?activeWindow:undefined;const result=win?await dialog.showSaveDialog(win,options):await dialog.showSaveDialog(options);return result.canceled?null:result.filePath??null;},
   reveal:path=>shell.showItemInFolder(path),
   changed:state=>{for(const win of liveWindows())win.webContents.send('moki:update-changed',state);},
  });
  installDesktopBridge();
  createTray();
  if(process.platform==='darwin')Menu.setApplicationMenu(Menu.buildFromTemplate([{role:'appMenu'},{role:'editMenu'},{role:'viewMenu'},{role:'windowMenu'}]));
  let login=process.argv.includes(AUTOSTART_ARGUMENT);
  if(process.platform==='darwin'&&app.isPackaged){try{login||=app.getLoginItemSettings().wasOpenedAtLogin;}catch(error){console.warn('无法读取本次登录启动状态：',String(error));}}
  await openWindow(!login||!desktopSettings.trayAvailable||pendingWhiteboards.pending);
  if(process.env.MOKI_WHITEBOARD_SMOKE!=='1')updates.start();
  app.on('activate',()=>{void openWindow().catch(showWindowError);});
}).catch(async error=>{console.error(error);if(process.env.MOKI_WHITEBOARD_SMOKE!=='1')dialog.showErrorBox('MOKI 白板启动失败',String(error));await server?.close();store?.close();app.exit(1);});
app.on("window-all-closed", () => { if (!lifecycle.exiting&&!migrationWindow)void lifecycle.quit(); });
app.on('before-quit',event=>lifecycle.beforeQuit(event));
