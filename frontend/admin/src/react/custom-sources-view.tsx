import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { adminApi, type AdminCustomSource, type CustomSourceOwner } from './api'
import { Button, ConfirmDialog, Empty, ErrorPanel, Icon, Loading, Modal, Panel, SelectMenu } from './components'
import { ViewFrame } from './view_frame'
import { useAdminStore } from './store'
import { formatBytes, formatDate } from '../../../shared/src/runtime'
import { reorderCustomSourceIds } from './custom-source-order'

function ownerLabel(owner: CustomSourceOwner): string {
  return owner === 'open' ? '公共音源' : `账户：${owner}`
}

function sourceName(source: AdminCustomSource): string {
  return String(source.name || source.id)
}

export function CustomSourcesView() {
  const users = useAdminStore(state => state.users)
  const sourceOwner = useAdminStore(state => state.sourceOwner)
  const sources = useAdminStore(state => state.sources)
  const busy = useAdminStore(state => state.busy)
  const error = useAdminStore(state => state.error)
  const setSourceOwner = useAdminStore(state => state.setSourceOwner)
  const loadView = useAdminStore(state => state.loadView)
  const notify = useAdminStore(state => state.notify)
  const [url, setUrl] = useState('')
  const [importError, setImportError] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [fileDragOver, setFileDragOver] = useState(false)
  const [action, setAction] = useState('')
  const [draggingSourceId, setDraggingSourceId] = useState('')
  const [dragOverSourceId, setDragOverSourceId] = useState('')
  const [removeTarget, setRemoveTarget] = useState<AdminCustomSource | null>(null)
  const [transferTarget, setTransferTarget] = useState<AdminCustomSource | null>(null)
  const [updateTarget, setUpdateTarget] = useState<AdminCustomSource | null>(null)
  const [updateUrl, setUpdateUrl] = useState('')
  const [targetOwner, setTargetOwner] = useState<CustomSourceOwner>('open')

  const userOptions = useMemo(
    () => users.filter(user => user.name !== '_open').map(user => ({ value: user.name, label: user.name })),
    [users],
  )
  const ownerOptions = useMemo(() => [{ value: 'open', label: '公共音源' }, ...userOptions], [userOptions])
  const visibleSources = useMemo(() => sources.filter(source => source.owner === sourceOwner), [sources, sourceOwner])
  const transferOptions = useMemo(
    () => [
      ...(sourceOwner !== 'open' ? [{ value: 'open', label: '公共音源' }] : []),
      ...userOptions.filter(option => option.value !== sourceOwner),
    ],
    [sourceOwner, userOptions],
  )

  useEffect(() => {
    if (sourceOwner !== 'open' && users.length && !users.some(user => user.name === sourceOwner)) setSourceOwner('open')
  }, [setSourceOwner, sourceOwner, users])

  const refresh = () => void loadView('sources')

  const importSource = async (event: FormEvent) => {
    event.preventDefault()
    const value = url.trim()
    if (!value) return
    setAction('import')
    setImportError('')
    try {
      await adminApi.importCustomSource(value, undefined, sourceOwner)
      setUrl('')
      notify(`已导入${ownerLabel(sourceOwner)}`)
      await loadView('sources')
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : '导入音源失败'
      const message = raw.includes('Private network URL is not allowed')
        ? '导入失败：该地址未解析到公网地址。请检查 URL；若本机使用代理 Fake-IP DNS，请先确认代理允许直连该域名。'
        : raw
      setImportError(message)
      notify(message)
    } finally {
      setAction('')
    }
  }

  const uploadSource = async (event: FormEvent) => {
    event.preventDefault()
    if (!file) return
    setAction('upload')
    try {
      const content = await file.text()
      const type = file.name.toLowerCase().endsWith('.json') ? 'json' : 'js'
      await adminApi.uploadCustomSource(file.name, content, type, sourceOwner)
      setFile(null)
      notify(`已上传至${ownerLabel(sourceOwner)}`)
      await loadView('sources')
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '上传音源失败')
    } finally {
      setAction('')
    }
  }

  const toggleSource = async (source: AdminCustomSource) => {
    setAction(`toggle:${source.id}`)
    try {
      await adminApi.toggleCustomSource(source.id, !source.enabled, source.owner)
      notify(source.enabled ? '音源已停用' : '音源已启用')
      await loadView('sources')
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '切换音源失败')
    } finally {
      setAction('')
    }
  }

  const removeSource = async () => {
    if (!removeTarget) return
    setAction(`delete:${removeTarget.id}`)
    try {
      await adminApi.deleteCustomSource(removeTarget.id, removeTarget.owner)
      notify('音源已删除')
      setRemoveTarget(null)
      await loadView('sources')
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '删除音源失败')
    } finally {
      setAction('')
    }
  }

  const updateSource = async (event: FormEvent) => {
    event.preventDefault()
    if (!updateTarget) return
    const source = updateTarget
    const url = updateUrl.trim() || undefined
    if (!url && !source.canUpdate) return
    setAction(`update:${source.id}`)
    try {
      await adminApi.updateCustomSource(source.id, source.owner, url)
      notify(`已更新“${sourceName(source)}”`)
      setUpdateTarget(null)
      setUpdateUrl('')
      await loadView('sources')
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '更新音源失败')
    } finally {
      setAction('')
    }
  }

  const reorderSource = async (sourceId: string, targetId: string, afterTarget: boolean) => {
    if (!sourceId || sourceId === targetId || action) return
    const ids = reorderCustomSourceIds(
      visibleSources.map(item => item.id),
      sourceId,
      targetId,
      afterTarget,
    )
    if (!ids) return
    setAction(`reorder:${sourceId}`)
    try {
      await adminApi.reorderCustomSources(sourceOwner, ids)
      await loadView('sources')
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '保存排序失败')
    } finally {
      setAction('')
    }
  }

  const assignSource = async () => {
    if (!transferTarget || !targetOwner || targetOwner === transferTarget.owner) return
    setAction(`assign:${transferTarget.id}`)
    try {
      await adminApi.assignCustomSource(transferTarget.id, transferTarget.owner, targetOwner)
      notify(`已转移至${ownerLabel(targetOwner)}`)
      setTransferTarget(null)
      await loadView('sources')
    } catch (cause) {
      notify(cause instanceof Error ? cause.message : '转移音源失败')
    } finally {
      setAction('')
    }
  }

  return (
    <ViewFrame>
      <ErrorPanel message={error} onRetry={refresh} />
      <Panel
        className="admin-custom-sources-panel"
        title="音源范围"
        actions={
          <div className="admin-react-toolbar admin-custom-source-scope">
            <SelectMenu label="音源范围" value={sourceOwner} options={ownerOptions} onChange={setSourceOwner} />
            <Button onClick={refresh} disabled={busy || Boolean(action)}>
              <Icon name="rotate" />
              刷新
            </Button>
          </div>
        }
      >
        <p className="admin-custom-source-hint">公共音源对所有播放器用户可用，账户专属音源只会被分配账户读取。</p>
        <p className="admin-custom-source-hint">
          自定义音源脚本在服务端进程内执行，不是安全沙箱。只导入来源可信的脚本；远程更新会直接运行下载到的新版本。
        </p>
        <div className="admin-custom-source-forms">
          <form className="admin-custom-source-form" onSubmit={importSource}>
            <div>
              <strong>从 URL 导入</strong>
              <small>导入远程 JavaScript 或 JSON 音源脚本</small>
            </div>
            <div className="admin-custom-source-input-row">
              <input
                className="admin-custom-source-url-input"
                type="url"
                value={url}
                onChange={event => {
                  setUrl(event.target.value)
                  if (importError) setImportError('')
                }}
                placeholder="https://example.com/source.js"
                aria-label="音源脚本 URL"
                required
              />
              <Button variant="primary" type="submit" disabled={action === 'import'}>
                {action === 'import' ? '导入中…' : '导入'}
              </Button>
            </div>
            {importError && (
              <p className="admin-custom-source-error" role="alert">
                {importError}
              </p>
            )}
          </form>
          <form className="admin-custom-source-form" onSubmit={uploadSource}>
            <div>
              <strong>上传脚本</strong>
              <small>选择 .js 或 .json 文件，目标为{ownerLabel(sourceOwner)}</small>
            </div>
            <div className="admin-custom-source-input-row">
              <label
                className={`admin-react-file-picker${fileDragOver ? ' is-file-drag' : ''}`}
                onDragOver={event => {
                  if (!event.dataTransfer.types.includes('Files')) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'copy'
                  setFileDragOver(true)
                }}
                onDragLeave={() => setFileDragOver(false)}
                onDrop={event => {
                  event.preventDefault()
                  setFileDragOver(false)
                  const dropped = Array.from(event.dataTransfer.files)
                  if (!dropped.length) return
                  if (dropped.length > 1) {
                    notify('一次只能选择一个文件')
                    return
                  }
                  const next = dropped[0]
                  if (!/\.(js|json)$/i.test(next.name)) {
                    notify('请选择 .js 或 .json 文件')
                    return
                  }
                  setFile(next)
                }}
              >
                <Icon name="file-code" />
                <span>{file?.name ?? '选择脚本文件'}</span>
                <input
                  className="admin-react-file-input"
                  type="file"
                  accept=".js,.json,application/javascript,application/json"
                  onChange={event => setFile(event.target.files?.[0] ?? null)}
                  aria-label="选择音源脚本"
                />
              </label>
              <Button variant="primary" type="submit" disabled={!file || action === 'upload'}>
                {action === 'upload' ? '上传中…' : '上传'}
              </Button>
            </div>
          </form>
        </div>
      </Panel>
      <Panel
        className="admin-custom-sources-list-panel"
        title={`${ownerLabel(sourceOwner)}列表`}
        actions={<span className="admin-custom-source-count">{visibleSources.length} 个</span>}
      >
        {busy && !sources.length ? (
          <Loading />
        ) : visibleSources.length ? (
          <div className="admin-custom-source-table-wrap">
            <table className="admin-custom-source-table">
              <caption className="sr-only">{ownerLabel(sourceOwner)}列表</caption>
              <thead>
                <tr>
                  <th scope="col">音源</th>
                  <th scope="col">支持平台</th>
                  <th scope="col">状态</th>
                  <th scope="col">大小</th>
                  <th scope="col">更新时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleSources.map((source, index) => {
                  const isDragging = draggingSourceId === source.id
                  const isDropTarget = dragOverSourceId === source.id
                  return (
                    <tr
                      key={`${source.owner}-${source.id}`}
                      className={`${isDragging ? 'is-dragging' : ''} ${isDropTarget ? 'is-drop-target' : ''}`.trim()}
                      onDragOver={event => {
                        if (!draggingSourceId || draggingSourceId === source.id) return
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                        setDragOverSourceId(source.id)
                      }}
                      onDrop={event => {
                        event.preventDefault()
                        const draggedId = event.dataTransfer.getData('text/plain') || draggingSourceId
                        const bounds = event.currentTarget.getBoundingClientRect()
                        const afterTarget = event.clientY >= bounds.top + bounds.height / 2
                        setDraggingSourceId('')
                        setDragOverSourceId('')
                        void reorderSource(draggedId, source.id, afterTarget)
                      }}
                    >
                      <th scope="row">
                        <div className="admin-custom-source-name">
                          <button
                            type="button"
                            className="admin-custom-source-drag-handle"
                            draggable={!action}
                            aria-label={`拖动排序 ${sourceName(source)}，也可按 Alt+上/下箭头移动`}
                            onDragStart={event => {
                              if (action) {
                                event.preventDefault()
                                return
                              }
                              event.dataTransfer.effectAllowed = 'move'
                              event.dataTransfer.setData('text/plain', source.id)
                              setDraggingSourceId(source.id)
                            }}
                            onDragEnd={() => {
                              setDraggingSourceId('')
                              setDragOverSourceId('')
                            }}
                            onKeyDown={event => {
                              if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
                              const target = visibleSources[index + (event.key === 'ArrowUp' ? -1 : 1)]
                              if (!target) return
                              event.preventDefault()
                              void reorderSource(source.id, target.id, event.key === 'ArrowDown')
                            }}
                          >
                            <Icon name="bars" />
                          </button>
                          <span className="admin-custom-source-icon">
                            <Icon name="plug" />
                          </span>
                          <span>
                            <strong>{sourceName(source)}</strong>
                            <small>
                              {source.author || '未知作者'}
                              {source.version ? ` · v${source.version}` : ''}
                            </small>
                          </span>
                        </div>
                        {source.error && <p className="admin-custom-source-error">{source.error}</p>}
                      </th>
                      <td>{source.supportedSources?.length ? source.supportedSources.join('、') : '—'}</td>
                      <td>
                        <span className={`admin-react-status ${source.enabled ? 'is-ok' : ''}`}>
                          {source.enabled ? '已启用' : '已停用'}
                        </span>
                      </td>
                      <td>{formatBytes(source.size)}</td>
                      <td>{formatDate(source.uploadTime)}</td>
                      <td>
                        <div className="admin-react-row-actions">
                          <Button onClick={() => void toggleSource(source)} disabled={Boolean(action)}>
                            {source.enabled ? '停用' : '启用'}
                          </Button>
                          <Button
                            onClick={() => {
                              setUpdateTarget(source)
                              setUpdateUrl('')
                            }}
                            disabled={Boolean(action)}
                          >
                            <Icon name="rotate" />
                            更新
                          </Button>
                          <Button
                            onClick={() => {
                              setTransferTarget(source)
                              setTargetOwner(source.owner === 'open' ? (userOptions[0]?.value ?? 'open') : 'open')
                            }}
                            disabled={!transferOptions.length || Boolean(action)}
                          >
                            转移
                          </Button>
                          <Button variant="danger" onClick={() => setRemoveTarget(source)} disabled={Boolean(action)}>
                            删除
                          </Button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty label={`暂无${ownerLabel(sourceOwner)}`} />
        )}
      </Panel>
      <ConfirmDialog
        open={Boolean(removeTarget)}
        title="删除自定义源"
        message={`确定删除“${removeTarget ? sourceName(removeTarget) : ''}”吗？此操作不可撤销。`}
        confirmLabel="删除"
        onClose={() => setRemoveTarget(null)}
        onConfirm={removeSource}
      />
      <Modal
        open={Boolean(updateTarget)}
        title="更新自定义源"
        onClose={() => {
          if (!action.startsWith('update:')) {
            setUpdateTarget(null)
            setUpdateUrl('')
          }
        }}
      >
        <form className="admin-react-form" onSubmit={updateSource}>
          <p>
            更新“{updateTarget ? sourceName(updateTarget) : ''}”的远程脚本。当前启用状态和排序会保留。
            更新后的脚本会在服务端进程内执行。
          </p>
          <label htmlFor="admin-custom-source-update-url">脚本 URL</label>
          <input
            id="admin-custom-source-update-url"
            type="url"
            value={updateUrl}
            onChange={event => setUpdateUrl(event.target.value)}
            placeholder={updateTarget?.canUpdate ? '留空以使用已保存的来源地址' : 'https://example.com/source.js'}
            required={!updateTarget?.canUpdate}
            disabled={action.startsWith('update:')}
          />
          <small>
            {updateTarget?.canUpdate
              ? '已保存的来源地址不会显示在页面中；留空即可拉取最新版本。'
              : '此音源没有保存来源地址，请输入对应的脚本 URL。'}
          </small>
          <div className="admin-react-dialog-actions">
            <Button
              onClick={() => {
                setUpdateTarget(null)
                setUpdateUrl('')
              }}
              disabled={action.startsWith('update:')}
            >
              取消
            </Button>
            <Button
              variant="primary"
              type="submit"
              disabled={Boolean(action) || (!updateTarget?.canUpdate && !updateUrl.trim())}
            >
              {action.startsWith('update:') ? '更新中…' : '更新音源'}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal open={Boolean(transferTarget)} title="转移音源归属" onClose={() => setTransferTarget(null)}>
        <p>将“{transferTarget ? sourceName(transferTarget) : ''}”转移到新的作用域后，原作用域将不再提供该音源。</p>
        <label className="admin-custom-source-transfer-field">
          目标作用域
          <SelectMenu
            label="目标作用域"
            value={targetOwner}
            options={transferOptions}
            onChange={setTargetOwner}
            disabled={!transferOptions.length}
          />
        </label>
        <div className="admin-react-dialog-actions">
          <Button onClick={() => setTransferTarget(null)} disabled={Boolean(action)}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => void assignSource()}
            disabled={!transferTarget || !targetOwner || targetOwner === transferTarget.owner || Boolean(action)}
          >
            {action.startsWith('assign:') ? '转移中…' : '确认转移'}
          </Button>
        </div>
      </Modal>
    </ViewFrame>
  )
}
