import {useEffect, useState} from 'react';
import {FolderOpen} from 'lucide-react';
import type {DataLocationSettings} from '../shared/data-location-contract.js';

export function DataLocationPanel({onBusyChange, onPendingChange}: {onBusyChange: (busy: boolean) => void; onPendingChange: (pending: boolean) => void}) {
  const bridge = window.mokiDesktop?.dataLocation;
  const [state, setState] = useState<DataLocationSettings>();
  const [path, setPath] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    if (bridge) void bridge.get().then(value => {if (live) {setState(value);setPath(value.pendingPath ?? value.path);onPendingChange(Boolean(value.pendingPath));}})
      .catch(error => {if (live) setError(String(error));});
    return () => {live = false;};
  }, [bridge, onPendingChange]);
  async function action(run: () => Promise<void>) {
    if (busy) return;
    setBusy(true);onBusyChange(true);setError('');
    try {await run();} catch (error) {setError(error instanceof Error ? error.message : String(error));}
    finally {setBusy(false);onBusyChange(false);}
  }
  const install = (value: DataLocationSettings) => {setState(value);setPath(value.pendingPath ?? value.path);onPendingChange(Boolean(value.pendingPath));};
  return <section className="settings-data-location" aria-label="白板数据位置">
    <h3>白板数据位置</h3>
    <p>迁移白板、页面、历史版本、缩略图、共享配置和内置素材，素材缓存位置也会一并更新。关联的外部文件保持原路径；原数据会保留。</p>
    {!bridge ? <p>数据位置由当前服务管理，请在桌面客户端中更改并迁移。</p> : state ? <>
      <label htmlFor="whiteboard-data-path">数据目录</label>
      <div className="settings-cache-input"><input id="whiteboard-data-path" value={path} readOnly={!state.canChange} disabled={busy} onChange={event => setPath(event.target.value)}/>
        <button aria-label="选择白板数据目录" disabled={busy || !state.canChange} onClick={() => void action(async () => {const value = await window.mokiDesktop?.selectLocalFolder?.();if (value) setPath(value);})}><FolderOpen size={18}/></button></div>
      <p className="settings-cache-detail">当前目录：{state.path}<br/>数据库：{state.dataPath}<br/>默认目录：{state.defaultPath}</p>
      {state.reason ? <p>{state.reason}</p> : null}
      {state.pendingPath ? <p role="status">待迁移到：{state.pendingPath}。下次启动时自动复制并校验；成功后切换到新位置，原目录不会删除。</p> : null}
      {state.error ? <p role="alert" className="manager-dialog-error">{state.error}</p> : null}
      <div className="settings-cache-actions">
        <button className="manager-primary" disabled={busy || !state.canChange || !path.trim() || path === (state.pendingPath ?? state.path)} onClick={() => void action(async () => install(await bridge.set(path)))}>{busy ? '正在处理…' : '保存新位置'}</button>
        <button disabled={busy || !window.mokiDesktop?.openLocalPath} onClick={() => void action(async () => {if (!await window.mokiDesktop?.openLocalPath?.(state.path)) throw new Error('无法打开当前数据目录');})}>打开数据目录</button>
        {state.pendingPath ? <><button className="manager-primary" disabled={busy} onClick={() => void action(() => bridge.restart())}>保存全部白板并重启迁移</button>
          <button disabled={busy} onClick={() => void action(async () => install(await bridge.cancel()))}>取消迁移</button></> : null}
      </div>
      <p className="settings-cache-detail">请选择空文件夹。迁移期间请暂停 Agent 操作；迁移完成后在 MCP 设置中复制新配置并重新连接 Agent。</p>
    </> : !error ? <p>正在读取数据位置…</p> : null}
    {error ? <p role="alert" className="manager-dialog-error">{error}</p> : null}
  </section>;
}
