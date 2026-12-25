// 当用户进入 "应用内" 时触发
import { toRef, watch, type WatchStopHandle } from "vue"
import { useRouteAndLiuRouter, type RouteAndLiuRouter } from "~/routes/liu-router"
import type { SimpleFunc } from "~/utils/basic/type-tool"
import { useWorkspaceStore } from "~/hooks/stores/useWorkspaceStore"

// 0: 尚未开始监听
// 1: 正在监听中
// 2: 已经进入了，并且 workspace 已经完成初始化
let status = 0
let list: SimpleFunc[] = []
let watchStop: WatchStopHandle

export function useEnterIntoApp(
  fn: SimpleFunc,
  triggerWhileEntered = true,
) {
  if(status === 2) {
    if(triggerWhileEntered) fn()
    return
  }

  list.push(fn)
  if(status === 1) return
  status = 1
  
  const wStore = useWorkspaceStore()
  const spaceId = toRef(wStore, "spaceId")
  const { route } = useRouteAndLiuRouter()

  watchStop = watch([route, spaceId], (
    [newV1, newV2]
  ) => {
    
    if(!newV2) return
    const pageName = newV1.name
    if(!pageName) return

    const { inApp } = newV1.meta
    if(inApp === false) return

    status = 2
    list.forEach(v => {
      v()
    })
    list = []
    watchStop?.()

  }, { immediate: true })
}

// 同 useEnterIntoApp 只是改成 promise 的形式
export function waitEnterIntoApp(rr: RouteAndLiuRouter, ms = 15000) {
  const store = useWorkspaceStore()
  return new Promise<boolean>(resolve => {
    let stop: WatchStopHandle | undefined
    let settled = false
    const finish = (ready: boolean) => {
      if(settled) return
      settled = true
      clearTimeout(timer)
      stop?.()
      resolve(ready)
    }
    const timer = setTimeout(() => finish(false), ms)
    // Each wait owns its watcher; a timed-out startup leaves no pending callbacks.
    stop = watch(() => [rr.route.name, rr.route.meta.inApp, store.spaceId], () => {
      if(rr.route.meta.inApp === false) finish(false)
      else if(rr.route.name && store.spaceId) finish(true)
    }, { immediate: true })
    if(settled) stop()
  })
}
