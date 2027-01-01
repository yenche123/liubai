import { 
  ref,
  watch,
  readonly,
} from "vue"
import { 
  useRouteAndLiuRouter,
  type RouteAndLiuRouter
} from "~/routes/liu-router"
import {
  useDocumentVisibility, 
  useThrottleFn,
  usePageLeave,
  useWindowFocus,
  useIdle,
} from "~/hooks/useVueUse";
import { 
  fetchHelloWorld, 
  fetchUserEnter, 
  fetchLatestUser,
} from "./tools/requests";
import time from "../basic/time";
import localCache from "../system/local-cache";
import liuEnv from "../liu-env";
import { logout } from "./tools/logout";
import { afterGettingUserData } from "./tools/after-getting-user-data";
import type { BoolFunc, LiuTimeout } from "~/utils/basic/type-tool"
import valTool from "../basic/val-tool";
import { waitEnterIntoApp } from "~/hooks/useEnterIntoApp";
import { getUser } from "./tools/some-funcs";
import { useWorkspaceStore } from "~/hooks/stores/useWorkspaceStore";
import liuConsole from "../debug/liu-console";
import { useNetworkStore } from "~/hooks/stores/useNetworkStore";
import { storeToRefs } from "pinia";
import { useGlobalStateStore } from "~/hooks/stores/useGlobalStateStore";
import { hydrateCloudUser } from "./tools/cloud-into-db";
import { getLocalFoundation } from "./tools/local-foundation";
import { refreshSpace } from "../system/tools/init-space";
import { withTimeout } from "./tools/with-timeout";
import { resumePreDownloadAfterUserEnter, resetPreDownloadProgress } from "./pre-download";
import type { LocalPreference } from "../system/tools/types";

const SEC_25 = 25 * time.SECOND
const MIN_5 = 5 * time.MINUTE
const MIN_25 = 25 * time.MINUTE
type SyncTrigger = "background" | "startup" | "retry"

// 事件总线，对云同步任务进行调度
class CloudEventBus {

  private static rr: RouteAndLiuRouter

  // 时间是否已校准
  private static isTimeCalibrated = false

  // 其他外部函数都监听该值的递增，再去做其他响应
  private static syncNum = ref(0)

  // 是否正在 main 流程中
  private static isMaining = false
  private static pendingStartup: Exclude<SyncTrigger, "background"> | undefined
  private static failedRecoverySpace: string | undefined

  // 上一次完成 main() 流程的时间戳
  private static lastFinishMainStamp = 0

  // 上一次 user enter 的时间戳
  private static lastUserEnterStamp = 0

  static init() {
    const backend = liuEnv.hasBackend()
    if(!backend) return

    const _this = this
    this.rr = useRouteAndLiuRouter()

    const preMain = useThrottleFn(() => {
      _this.main()
    }, 3500)


    // 监听网络、窗口是否可视、鼠标是否已经离开当前窗口......等变化
    const visibility = useDocumentVisibility()
    const hasLeftPage = usePageLeave()
    const nStore = useNetworkStore()
    const focused = useWindowFocus()
    const { idle } = useIdle()
    const { level: netLevel } = storeToRefs(nStore)

    watch([netLevel, visibility, hasLeftPage, focused, idle], (
      [newV1, newV2, newV3, newV4, newV5],
      [oldV1, oldV2, oldV3, oldV4, oldV5],
    ) => {

      // 当前分页被隐藏，并且非刚启动时（刚启动时，oldV2 为 undefined）
      if(newV2 === "hidden" && oldV2) return

      const networkRecovered = newV1 > 0 && oldV1 === 0
      const becameVisible = newV2 === "visible" && oldV2 === "hidden"
      if((networkRecovered || becameVisible) && this.needsStartupSync()) {
        void this.main("startup")
        return
      }

      if(!_this.isTimeCalibrated || (newV1 && !oldV1)) {
        preMain()
        return
      }

      if(becameVisible) {
        preMain()
        return
      }

      // had left the window and now it's back
      if(!newV3 && oldV3) {
        preMain()
        return
      }

      if(newV4 && !oldV4) {
        preMain()
        return
      }

      if(!newV5 && oldV5) {
        preMain()
        return
      }

    }, { immediate: true })

    watch([
      () => this.rr.route.name,
      () => this.getRequestedSpace(),
      () => this.isInApp(),
    ], ([name, spaceId, inApp], [oldName, oldSpaceId]) => {
      // The initial navigation is handled by router.isReady() in main().
      if(name && oldName && inApp && (this.needsStartupSync() || spaceId !== oldSpaceId)) {
        void this.main("startup")
      }
    })

    setInterval(() => {
      preMain()
    }, MIN_5)

  }


  static async retryStartup() {
    await this.main("retry")
  }

  private static async main(trigger: SyncTrigger = "background") {
    if(this.isMaining) {
      if(trigger === "retry" || (trigger === "startup" && !this.pendingStartup)) {
        this.pendingStartup = trigger
      }
      return
    }
    if(trigger === "background" && time.isWithinMillis(this.lastFinishMainStamp, SEC_25)) return
    this.isMaining = true
    const state = useGlobalStateStore()
    const workspace = useWorkspaceStore()
    let workspaceReady: boolean | undefined
    let recovering: boolean | undefined
    let requestedSpace: string | undefined
    let session: LocalPreference | undefined

    try {
      await withTimeout(() => this.rr.router.isReady())
      if(!this.isInApp() || !localCache.hasLoginWithBackend()) {
        this.setStartupRecovery(state, "idle")
        // Login requests also depend on the calibrated clock.
        if(!this.isTimeCalibrated && useNetworkStore().level > 0) await this.timeCalibrate()
        return
      }
      session = localCache.getPreference()
      const userId = session.local_id
      if(!userId) return
      requestedSpace = this.getRequestedSpace()
      const foundation = await withTimeout(() => getLocalFoundation(userId, requestedSpace))
      if(!this.isSameSession(session) || !this.isCurrentWorkspace(requestedSpace)) return

      workspaceReady = foundation.workspaceReady
      const awaitingUserEnter = this.isAwaitingPreDownloadResume()
      const retryingRecovery = state.startupRecovery !== "idle"
        && (trigger === "retry" || this.failedRecoverySpace === (requestedSpace ?? ""))
      recovering = !workspaceReady || awaitingUserEnter || retryingRecovery
      const needsStartupSync = this.needsStartupSync()
      this.setStartupRecovery(state, recovering ? "restoring" : "idle")

      if(workspaceReady) {
        const needsRefresh = requestedSpace ? workspace.spaceId !== requestedSpace
          : !workspace.spaceId || (workspace.isCollaborative && this.rr.route.meta.checkWorkspace !== false)
        if(needsRefresh) {
          await withTimeout(signal => refreshSpace(workspace, this.rr.route, signal))
          if(!this.isSameSession(session) || !this.isCurrentWorkspace(requestedSpace)) return
        }
        // Cached workspace changes need local initialization even during the cloud cooldown.
        if(trigger !== "retry" && !needsStartupSync && time.isWithinMillis(this.lastFinishMainStamp, SEC_25)) return
      }

      const online = useNetworkStore().level > 0
      const calibrated = online && (this.isTimeCalibrated || await this.timeCalibrate())
      if(!this.isSameSession(session) || !this.isCurrentWorkspace(requestedSpace)) return
      if(!calibrated) {
        if(recovering) this.setStartupRecovery(state, "failed", requestedSpace)
        return
      }

      // A missing cache cannot initialize the workspace until user-enter restores it.
      if(workspaceReady && !await waitEnterIntoApp(this.rr)) {
        if(recovering && this.isSameSession(session) && this.isCurrentWorkspace(requestedSpace)) {
          this.setStartupRecovery(state, "failed", requestedSpace)
        }
        return
      }
      if(!this.isSameSession(session) || !this.isCurrentWorkspace(requestedSpace)) return
      const entered = await this.userEnter(session, userId, requestedSpace, foundation, recovering)
      if(!this.isSameSession(session)) return
      if(entered === "redirected") {
        this.setStartupRecovery(state, "idle")
        this.lastUserEnterStamp = 0
        this.lastFinishMainStamp = 0
        return
      }
      if(!this.isCurrentWorkspace(requestedSpace)) return
      if(!entered) {
        if(recovering && state.startupRecovery === "restoring") {
          this.setStartupRecovery(state, "failed", requestedSpace)
        }
        return
      }
      this.setStartupRecovery(state, "idle")
      resumePreDownloadAfterUserEnter()
      this.syncNum.value += 1
      this.lastFinishMainStamp = time.getTime()
    } catch(err) {
      console.warn("Cloud startup failed", err)
      if((recovering ?? !workspaceReady) && this.isInApp() && localCache.hasLoginWithBackend()
        && (!session || (this.isSameSession(session) && this.isCurrentWorkspace(requestedSpace)))) {
        this.setStartupRecovery(state, "failed", requestedSpace)
      }
    } finally {
      if(session && state.startupRecovery === "restoring"
        && (!this.isSameSession(session) || !this.isCurrentWorkspace(requestedSpace))) {
        this.setStartupRecovery(state, "idle")
      }
      this.isMaining = false
      const pending = this.pendingStartup
      this.pendingStartup = undefined
      if(pending) void this.main(pending)
    }
  }

  private static isAwaitingPreDownloadResume() {
    return Boolean(localCache.getPreference().preDownloadCheckpoint?.awaitingUserEnter)
  }

  private static setStartupRecovery(
    state: ReturnType<typeof useGlobalStateStore>,
    status: "idle" | "restoring" | "failed",
    requestedSpace?: string,
  ) {
    state.startupRecovery = status
    this.failedRecoverySpace = status === "failed" ? (requestedSpace ?? "") : undefined
  }

  private static needsStartupSync() {
    return this.syncNum.value === 0
      || useGlobalStateStore().startupRecovery !== "idle"
      || this.isAwaitingPreDownloadResume()
  }

  private static isInApp() {
    return this.rr.route.meta.inApp !== false
  }

  private static getRequestedSpace() {
    const spaceId = this.rr.route.params.workspaceId
    return typeof spaceId === "string" ? spaceId : undefined
  }

  private static isCurrentWorkspace(spaceId: string | undefined) {
    return this.isInApp() && this.getRequestedSpace() === spaceId
  }

  private static isSameSession(session: LocalPreference) {
    const current = localCache.getPreference()
    return current.local_id === session.local_id && current.token === session.token
      && current.serial === session.serial && current.client_key === session.client_key
  }

  // 去对齐时间
  private static async timeCalibrate() {
    const t1 = time.getLocalTime()
    const res = await withTimeout(signal => fetchHelloWorld({ signal }))
    const t2 = time.getLocalTime()
    
    // console.log("fetchHelloWorld.......")
    // console.log(res)
    // console.log(" ")

    const clientStamp = Math.round((t2 + t1) / 2)
    const { code, data } = res

    if(code === "0000" && data) {
      const theStamp = data.stamp
      const diff = theStamp - clientStamp
      time.setDiff(diff)

      this.isTimeCalibrated = true
      return true
    }

    return false
  }

  // 去执行用户进入应用的流程
  private static async userEnter(
    session: LocalPreference,
    userId: string,
    requestedSpace: string | undefined,
    foundation: Awaited<ReturnType<typeof getLocalFoundation>>,
    recovering: boolean,
  ) {
    if(!recovering && time.isWithinMillis(this.lastUserEnterStamp, MIN_25)) {
      return true
    }

    const res = await withTimeout(signal => fetchUserEnter({ signal }))
    if(!this.isSameSession(session)) return false
    const { code, data: d } = res
    if(code === "0000" && d?.spaceMemberList) {
      if(d.new_serial && d.new_token) {
        localCache.setPreference("serial", d.new_serial)
        localCache.setPreference("token", d.new_token)
        useWorkspaceStore().updateSerialAndToken(d.new_serial, d.new_token)
        // Keep subsequent guards valid after the server rotates credentials.
        session.serial = d.new_serial
        session.token = d.new_token
      }
      if(!foundation.workspaceReady) {
        const personal = d.spaceMemberList.find(v => v.spaceType === "ME" && v.space_owner === userId)
        if(!foundation.personalReady && !personal) return false
        if(!foundation.personalReady && personal) {
          // Persist reset intent before committing hydrated tables so a timeout
          // or reload cannot skip full history backfill on the next startup.
          resetPreDownloadProgress(personal.spaceId)
        }
        const restored = await withTimeout(signal => hydrateCloudUser(userId, d, {
          onlyMissing: true, signal,
        }))
        if(!restored || !this.isSameSession(session)) return false
        if(!foundation.personalReady && personal) {
          const { personalReady } = await withTimeout(() => getLocalFoundation(userId))
          if(!personalReady || !this.isSameSession(session)) return false
        }
        if(!this.isCurrentWorkspace(requestedSpace)) return false
        await withTimeout(signal => refreshSpace(useWorkspaceStore(), this.rr.route, signal))
        if(!await waitEnterIntoApp(this.rr)) return false
      }
      if(!this.isSameSession(session) || !this.isCurrentWorkspace(requestedSpace)) return false
      const updated = await afterGettingUserData(d, this.rr, {
        isRefresh: true,
        onWorkspaceUnavailable: () => {
          if(this.isSameSession(session) && this.isCurrentWorkspace(requestedSpace)) {
            this.setStartupRecovery(useGlobalStateStore(), "idle")
          }
        },
      })
      if(updated === true && this.isSameSession(session) && this.isCurrentWorkspace(requestedSpace)) {
        this.lastUserEnterStamp = time.getTime()
        liuConsole.sendMessage("User entered successfully")
      }
      return updated
    }

    if(code === "E4003") {
      this.syncNum.value = 0
      this.lastUserEnterStamp = 0
      this.setStartupRecovery(useGlobalStateStore(), "idle")
      logout(this.rr)
      liuConsole.sendMessage("User's token has expired")
    }
    return false
  }

  /**
   * 等待若干秒确认状态已经 ok (由 syncNum 来确认状态)
   * @param ms 超时阈值，单位毫秒
   * @returns 
   */
  private static checkEverythingOk(
    ms = 5000,
  ): Promise<boolean> {
    const syncNum = this.syncNum
    if(syncNum.value > 0) return valTool.getPromise(true)

    let _resolve: BoolFunc
    const _wait = (a: BoolFunc) => {
      _resolve = a
    }

    let timeout: LiuTimeout
    const stop = watch(syncNum, (newV) => {
      if(timeout) clearTimeout(timeout)
      stop()
      _resolve(true)
    })

    timeout = setTimeout(() => {
      stop?.()
      timeout = undefined
      _resolve(false)
    }, ms)

    return new Promise(_wait)
  }

  // manually getting latest user info
  static async getLatestUserInfo() {
    const isOk = await this.checkEverythingOk()
    if(!isOk) return

    // to fetch
    const res = await fetchLatestUser()
    const { code, data: d } = res
    if(code === "0000" && d) {
      const res2 = await afterGettingUserData(d, this.rr)
      if(res2 === true) return d
    }

    // check if need to logout
    if(code === "E4003") {
      // to logout
      logout(this.rr)
    }

  }


  /** get UserLocalTable from DB directly */
  static async getUserFromDB() {
    const res = await getUser()
    return res
  }

  // syncNum.value >= 1 as soon as everything has been ok and
  // has fetched the latest user info
  static getSyncNum() {
    return readonly(this.syncNum)
  }

  static addSyncNumManually() {
    this.syncNum.value += 1
  }

  /** call it after just logging in */
  static justLogged() {
    this.setStartupRecovery(useGlobalStateStore(), "idle")
    const now = time.getTime()
    this.lastUserEnterStamp = now
    this.lastFinishMainStamp = now
    this.syncNum.value += 1
  }

  static toLogout() {
    this.setStartupRecovery(useGlobalStateStore(), "idle")
    this.lastUserEnterStamp = 0
    this.lastFinishMainStamp = 0
    this.syncNum.value = 0
    logout(this.rr)
  }
  

}

export { CloudEventBus }
