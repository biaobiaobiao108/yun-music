import { useEffect, useState, type FormEvent } from 'react'
import { adminApi, type AdminStatus, type AdminUser, type DatabaseStorageStats } from './api'
import {
  Button,
  ConfirmDialog,
  Empty,
  ErrorPanel,
  Icon,
  Loading,
  Modal,
  Panel,
  SelectMenu,
  StatCard,
  formatUptime,
} from './components'
import { useAdminStore } from './store'
import { formatBytes } from '../../../shared/src/runtime'
import { ViewFrame } from './view_frame'

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

function useViewState() {
  const busy = useAdminStore(state => state.busy)
  const error = useAdminStore(state => state.error)
  const loadView = useAdminStore(state => state.loadView)
  return { busy, error, retry: () => void loadView() }
}

type ConfirmRequest = { title: string; message: string; confirmLabel?: string; onConfirm: () => void | Promise<void> }

function storageSummary(
  stats: AdminStatus['cacheStats'],
  key: 'cache' | 'music',
): { fileCount: number; totalSize: number } {
  const value = stats?.[key]
  if (!value || typeof value !== 'object') return { fileCount: 0, totalSize: 0 }
  const record = value as Record<string, unknown>
  return {
    fileCount: Number(record.fileCount ?? record.count) || 0,
    totalSize: Number(record.totalSize ?? record.size) || 0,
  }
}

export function DashboardView() {
  const status = useAdminStore(state => state.status)
  const users = useAdminStore(state => state.users)
  const setView = useAdminStore(state => state.setView)
  const { busy, error, retry } = useViewState()
  const cache = storageSummary(status?.cacheStats, 'cache')
  const downloads = storageSummary(status?.cacheStats, 'music')
  return (
    <ViewFrame>
      <ErrorPanel message={error} onRetry={retry} />
      {busy && !status ? (
        <Loading />
      ) : (
        <>
          <div className="admin-react-stats-grid">
            <StatCard label="用户数量" value={status?.users ?? users.length} icon="users" />
            <StatCard label="服务状态" value={status?.publicAccess ? '公开访问' : '需登录访问'} icon="shield-halved" />
            <StatCard label="系统 CPU" value={`${status?.cpuUsage ?? '0.00'}%`} icon="microchip" />
            <StatCard label="进程内存" value={`${status?.processMemoryUsage ?? '0.00'}%`} icon="memory" />
          </div>
          <div className="admin-react-storage-summary" aria-label="缓存与下载统计">
            <article className="admin-react-storage-stat">
              <span className="admin-react-storage-icon">
                <Icon name="database" />
              </span>
              <div>
                <span>缓存歌曲</span>
                <strong>{cache.fileCount} 首</strong>
                <small>占用 {formatBytes(cache.totalSize)}</small>
              </div>
            </article>
            <article className="admin-react-storage-stat">
              <span className="admin-react-storage-icon">
                <Icon name="download" />
              </span>
              <div>
                <span>下载歌曲</span>
                <strong>{downloads.fileCount} 首</strong>
                <small>占用 {formatBytes(downloads.totalSize)}</small>
              </div>
            </article>
          </div>
          <div className="admin-react-two-column">
            <Panel title="运行概览">
              <dl className="admin-react-definition-list">
                <div>
                  <dt>运行时间</dt>
                  <dd>{formatUptime(status?.uptime)}</dd>
                </div>
                <div>
                  <dt>处理器</dt>
                  <dd>{String(status?.cpuModel || '—')}</dd>
                </div>
                <div>
                  <dt>内存占用</dt>
                  <dd>{formatBytes(status?.memory)}</dd>
                </div>
                <div>
                  <dt>缓存限制</dt>
                  <dd>
                    {formatBytes(typeof status?.cacheLimit === 'number' ? status.cacheLimit * 1024 * 1024 : undefined)}
                  </dd>
                </div>
              </dl>
            </Panel>
            <Panel title="快捷操作">
              <div className="admin-react-quick-actions">
                <Button variant="primary" onClick={() => setView('users')}>
                  <Icon name="user-plus" />
                  添加用户
                </Button>
                <Button onClick={() => setView('storage')}>
                  <Icon name="hard-drive" />
                  存储管理
                </Button>
                <Button onClick={() => setView('logs')}>
                  <Icon name="file-lines" />
                  查看日志
                </Button>
                <Button onClick={() => setView('config')}>
                  <Icon name="gear" />
                  系统配置
                </Button>
              </div>
            </Panel>
          </div>
        </>
      )}
    </ViewFrame>
  )
}

export function UsersView() {
  const users = useAdminStore(state => state.users)
  const pendingCleanups = useAdminStore(state => state.pendingUserCleanups)
  const { busy, error, retry } = useViewState()
  const [selected, setSelected] = useState<string[]>([])
  const [dialog, setDialog] = useState<'add' | 'edit' | null>(null)
  const [editing, setEditing] = useState<AdminUser | null>(null)
  const [query, setQuery] = useState('')
  const [deleteData, setDeleteData] = useState(false)
  const [cleaningUp, setCleaningUp] = useState(false)
  const [confirmation, setConfirmation] = useState<ConfirmRequest | null>(null)
  const filtered = users.filter(user => user.name.toLowerCase().includes(query.toLowerCase()))
  const allSelected = filtered.length > 0 && filtered.every(user => selected.includes(user.name))
  const loadView = useAdminStore(state => state.loadView)
  const notify = useAdminStore(state => state.notify)
  const removeUsers = async (names: string[], retryCleanup = false) => {
    if (!names.length) return
    setCleaningUp(true)
    try {
      const result = await adminApi.deleteUsers(names, !retryCleanup && deleteData, retryCleanup)
      setSelected([])
      notify(result.cleanupWarnings?.length ? '部分账户文件仍待清理' : retryCleanup ? '账户文件已清理' : '用户已删除')
      await loadView('users')
    } catch (e) {
      notify(e instanceof Error ? e.message : '删除失败')
    } finally {
      setCleaningUp(false)
    }
  }
  const requestDeleteUsers = (names: string[]) => {
    if (!names.length) return
    setConfirmation({
      title: '删除用户',
      message: `确定删除 ${names.length} 个用户吗？${deleteData ? '歌单、设置与用户目录都会一并删除，且无法恢复。' : '账号会被删除，但歌单与设置会保留，重新创建同名用户即可继续使用；下载目录也会留在磁盘上。'}`,
      confirmLabel: '删除',
      onConfirm: () => removeUsers(names),
    })
  }
  return (
    <ViewFrame>
      <ErrorPanel message={error} onRetry={retry} />
      <Panel
        className="admin-users-panel"
        title="用户列表"
        actions={
          <div className="admin-react-toolbar admin-users-toolbar">
            <label className="admin-react-search-field">
              <Icon name="magnifying-glass" />
              <span className="sr-only">筛选用户</span>
              <input
                aria-label="筛选用户"
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder="搜索用户"
              />
            </label>
            <Button className="admin-users-add" variant="primary" onClick={() => setDialog('add')}>
              <Icon name="plus" />
              新增用户
            </Button>
          </div>
        }
      >
        {pendingCleanups.length > 0 && (
          <ErrorPanel
            message={`待清理的账户文件（${pendingCleanups.length}）：${pendingCleanups.join('、')}`}
            onRetry={cleaningUp ? undefined : () => void removeUsers(pendingCleanups.slice(0, 100), true)}
          />
        )}
        <div className="admin-react-batch-bar">
          <label>
            <input
              type="checkbox"
              checked={allSelected}
              onChange={event => setSelected(event.target.checked ? filtered.map(user => user.name) : [])}
            />
            全选
          </label>
          <span>已选择 {selected.length} 项</span>
          <label>
            <input type="checkbox" checked={deleteData} onChange={event => setDeleteData(event.target.checked)} />
            同时删除用户数据（歌单、设置、目录）
          </label>
          <Button
            variant="danger"
            disabled={!selected.length || cleaningUp}
            onClick={() => requestDeleteUsers(selected)}
          >
            <Icon name="trash" />
            批量删除
          </Button>
        </div>
        {busy && !users.length ? (
          <Loading />
        ) : filtered.length ? (
          <div className="admin-react-table-wrap">
            <table className="admin-react-table">
              <caption className="sr-only">用户列表</caption>
              <thead>
                <tr>
                  <th scope="col">选择</th>
                  <th scope="col">用户名</th>
                  <th scope="col">密码状态</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(user => (
                  <tr key={user.name}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`选择 ${user.name}`}
                        checked={selected.includes(user.name)}
                        onChange={event =>
                          setSelected(current =>
                            event.target.checked
                              ? [...new Set([...current, user.name])]
                              : current.filter(name => name !== user.name),
                          )
                        }
                      />
                    </td>
                    <th scope="row">{user.name}</th>
                    <td>
                      <span className={`admin-react-status ${user.hasPassword ? 'is-ok' : ''}`}>
                        {user.hasPassword ? '已设置密码' : '公开用户'}
                      </span>
                    </td>
                    <td>
                      <div className="admin-react-row-actions">
                        <Button
                          onClick={() => {
                            setEditing(user)
                            setDialog('edit')
                          }}
                          disabled={user.name === '_open'}
                        >
                          编辑
                        </Button>
                        <Button
                          variant="danger"
                          onClick={() => requestDeleteUsers([user.name])}
                          disabled={user.name === '_open'}
                        >
                          删除
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty label="暂无用户" />
        )}
      </Panel>
      <UserDialog open={dialog === 'add'} mode="add" user={null} onClose={() => setDialog(null)} />
      <UserDialog
        open={dialog === 'edit'}
        mode="edit"
        user={editing}
        onClose={() => {
          setDialog(null)
          setEditing(null)
        }}
      />
      <ConfirmDialog
        open={Boolean(confirmation)}
        title={confirmation?.title ?? ''}
        message={confirmation?.message ?? ''}
        confirmLabel={confirmation?.confirmLabel}
        onClose={() => setConfirmation(null)}
        onConfirm={() => confirmation?.onConfirm()}
      />
    </ViewFrame>
  )
}

function UserDialog({
  open,
  mode,
  user,
  onClose,
}: {
  open: boolean
  mode: 'add' | 'edit'
  user: AdminUser | null
  onClose: () => void
}) {
  const loadView = useAdminStore(state => state.loadView)
  const notify = useAdminStore(state => state.notify)
  const [name, setName] = useState(user?.name ?? '')
  const [password, setPassword] = useState('')
  const nameId = `admin-user-name-${mode}`
  const passwordId = `admin-user-password-${mode}`
  useEffect(() => {
    setName(user?.name ?? '')
    setPassword('')
  }, [user, open])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      if (mode === 'add') await adminApi.addUser(name, password)
      else if (user) await adminApi.updateUser(user.name, { newName: name, ...(password ? { password } : {}) })
      notify(mode === 'add' ? '用户已创建' : '用户已更新')
      onClose()
      await loadView('users')
    } catch (e) {
      notify(e instanceof Error ? e.message : '保存失败')
    }
  }
  return (
    <Modal open={open} title={mode === 'add' ? '新增用户' : '编辑用户'} onClose={onClose}>
      <form className="admin-react-form" onSubmit={submit}>
        <label htmlFor={nameId}>用户名</label>
        <input
          id={nameId}
          value={name}
          onChange={event => setName(event.target.value)}
          autoComplete="username"
          required
          disabled={user?.name === '_open'}
        />
        <label htmlFor={passwordId}>{mode === 'add' ? '密码' : '新密码'}</label>
        <input
          id={passwordId}
          type="password"
          value={password}
          onChange={event => setPassword(event.target.value)}
          autoComplete={mode === 'add' ? 'new-password' : 'new-password'}
          required={mode === 'add'}
          placeholder={mode === 'edit' ? '留空表示不修改' : ''}
        />
        <div className="admin-react-form-actions">
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" type="submit">
            保存
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function LogsView() {
  const logs = useAdminStore(state => state.logs)
  const logType = useAdminStore(state => state.logType)
  const setLogType = useAdminStore(state => state.setLogType)
  const { error, retry } = useViewState()
  return (
    <ViewFrame>
      <ErrorPanel message={error} onRetry={retry} />
      <Panel
        actions={
          <div className="admin-react-toolbar">
            <SelectMenu
              label="日志类型"
              value={logType}
              options={[
                { value: 'app', label: '应用日志' },
                { value: 'access', label: '访问日志' },
                { value: 'login', label: '登录日志' },
                { value: 'error', label: '错误日志' },
              ]}
              onChange={value => setLogType(value as 'app' | 'access' | 'login' | 'error')}
            />
            <Button onClick={retry}>
              <Icon name="rotate" />
              刷新
            </Button>
          </div>
        }
      >
        <pre className="admin-react-log-view" aria-label="系统日志">
          {logs.length ? logs.join('\n') : '暂无日志'}
        </pre>
      </Panel>
    </ViewFrame>
  )
}

export function BackupView() {
  const notify = useAdminStore(state => state.notify)
  const [backupFile, setBackupFile] = useState<File | null>(null)
  const [backupDragOver, setBackupDragOver] = useState(false)
  const [playerPassword, setPlayerPassword] = useState('')
  const [databaseStats, setDatabaseStats] = useState<DatabaseStorageStats | null>(null)
  const [busyAction, setBusyAction] = useState('')
  const [confirmation, setConfirmation] = useState<ConfirmRequest | null>(null)

  useEffect(() => {
    void adminApi
      .databaseStats()
      .then(result => setDatabaseStats(result.data ?? null))
      .catch(error => notify(error instanceof Error ? error.message : '数据库空间读取失败'))
  }, [notify])

  const downloadBackup = async () => {
    setBusyAction('download-backup')
    try {
      downloadBlob(await adminApi.backup(), `yun-yin-backup-${new Date().toISOString().slice(0, 10)}.zip`)
      notify('全量备份已开始下载')
    } catch (error) {
      notify(error instanceof Error ? error.message : '备份下载失败')
    } finally {
      setBusyAction('')
    }
  }

  const restoreBackup = async () => {
    if (!backupFile) return
    setBusyAction('restore-backup')
    try {
      await adminApi.restoreBackup(backupFile, playerPassword)
      setPlayerPassword('')
      notify('全量备份已恢复，页面即将刷新')
      window.setTimeout(() => window.location.reload(), 1200)
    } catch (error) {
      notify(error instanceof Error ? error.message : '备份恢复失败')
      setBusyAction('')
    }
  }

  const restart = async () => {
    setBusyAction('restart')
    try {
      await adminApi.restart()
      notify('服务器正在重启，页面将在稍后刷新')
      window.setTimeout(() => window.location.reload(), 5000)
    } catch (error) {
      notify(error instanceof Error ? error.message : '重启失败')
      setBusyAction('')
    }
  }

  const compactDatabase = async () => {
    setBusyAction('compact-database')
    try {
      const result = await adminApi.vacuum()
      setDatabaseStats(result.data?.after ?? null)
      notify(`数据库空间整理完成，回收 ${formatBytes(result.data?.reclaimedBytes ?? 0)}`)
    } catch (error) {
      notify(error instanceof Error ? error.message : '数据库压缩失败')
    } finally {
      setBusyAction('')
    }
  }

  const requestDownloadBackup = () =>
    setConfirmation({
      title: '下载全量备份',
      message: '确定创建并下载全量 ZIP 备份吗？',
      confirmLabel: '开始下载',
      onConfirm: downloadBackup,
    })
  const requestRestoreBackup = (event: FormEvent) => {
    event.preventDefault()
    if (backupFile)
      setConfirmation({
        title: '恢复全量备份',
        message: '确定用此 ZIP 覆盖服务器数据吗？此操作不可撤销。',
        confirmLabel: '覆盖并恢复',
        onConfirm: restoreBackup,
      })
  }
  const requestRestart = () =>
    setConfirmation({
      title: '重启服务',
      message: '确定重启服务器吗？当前请求可能会被中断。',
      confirmLabel: '重启服务',
      onConfirm: restart,
    })
  const requestDatabaseCompaction = () =>
    setConfirmation({
      title: '整理数据库空间',
      message: '此操作会重写数据库文件，并可能短暂占用额外磁盘空间。',
      confirmLabel: '整理空间',
      onConfirm: compactDatabase,
    })

  return (
    <ViewFrame>
      <Panel title="全量备份">
        <div className="admin-backup-toolbar">
          <Button onClick={requestDownloadBackup} disabled={Boolean(busyAction)}>
            <Icon name="download" />
            下载备份
          </Button>
          <form onSubmit={requestRestoreBackup} className="admin-react-upload-form admin-backup-upload">
            <label
              className={`admin-react-file-picker${backupDragOver ? ' is-file-drag' : ''}`}
              onDragOver={event => {
                if (!event.dataTransfer.types.includes('Files')) return
                event.preventDefault()
                event.dataTransfer.dropEffect = 'copy'
                setBackupDragOver(true)
              }}
              onDragLeave={() => setBackupDragOver(false)}
              onDrop={event => {
                event.preventDefault()
                setBackupDragOver(false)
                const dropped = Array.from(event.dataTransfer.files)
                if (!dropped.length) return
                if (dropped.length > 1) {
                  notify('一次只能选择一个文件')
                  return
                }
                const next = dropped[0]
                if (!/\.zip$/i.test(next.name)) {
                  notify('请选择 ZIP 备份文件')
                  return
                }
                setBackupFile(next)
              }}
            >
              <Icon name="file-zipper" />
              <span>{backupFile?.name ?? '选择备份 ZIP'}</span>
              <input
                className="admin-react-file-input"
                type="file"
                accept=".zip,application/zip"
                onChange={event => setBackupFile(event.target.files?.[0] ?? null)}
                aria-label="选择全量备份文件"
              />
            </label>
            <input
              type="password"
              aria-label="迁移时使用的播放器密码（可选）"
              placeholder="播放器密码（可选）"
              title="备份启用了播放器认证且本实例尚未设置播放器密码时填写"
              autoComplete="new-password"
              maxLength={1024}
              value={playerPassword}
              onChange={event => setPlayerPassword(event.target.value)}
            />
            <Button variant="danger" type="submit" disabled={!backupFile || Boolean(busyAction)}>
              恢复
            </Button>
          </form>
        </div>
      </Panel>
      <Panel title="服务维护">
        <div className="admin-database-toolbar">
          <div className="admin-database-summary">
            <span>数据库文件 {formatBytes(databaseStats?.fileBytes)}</span>
            <span>空闲空间 {formatBytes(databaseStats?.freeBytes)}</span>
          </div>
          <Button onClick={requestDatabaseCompaction} disabled={Boolean(busyAction)}>
            <Icon name="compress" />
            整理数据库空间
          </Button>
          <Button onClick={requestRestart} disabled={Boolean(busyAction)}>
            <Icon name="rotate" />
            重启服务
          </Button>
        </div>
      </Panel>
      <ConfirmDialog
        open={Boolean(confirmation)}
        title={confirmation?.title ?? ''}
        message={confirmation?.message ?? ''}
        confirmLabel={confirmation?.confirmLabel}
        onClose={() => setConfirmation(null)}
        onConfirm={() => confirmation?.onConfirm()}
      />
    </ViewFrame>
  )
}
