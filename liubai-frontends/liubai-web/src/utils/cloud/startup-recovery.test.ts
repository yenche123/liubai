import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createPinia, setActivePinia } from "pinia"
import { effectScope, nextTick, reactive, ref, type EffectScope } from "vue"
import type { LocalPreference } from "~/utils/system/tools/types"
import type { UserSettingsAPI } from "~/requests/req-types"
import type { RouteAndLiuRouter } from "~/routes/liu-router"

const mocks = vi.hoisted(() => ({
  preference: {} as LocalPreference,
  network: { level: 2 },
  fetchHelloWorld: vi.fn(),
  fetchUserEnter: vi.fn(),
  afterGettingUserData: vi.fn(),
  showModal: vi.fn(),
  logout: vi.fn(),
  notify: vi.fn(),
  imageFromCloudToStore: vi.fn(),
  preDownloadResume: vi.fn(),
  resetPreDownloadProgress: vi.fn(),
  rr: {} as RouteAndLiuRouter,
  autoStart: false,
}))
vi.mock("~/utils/system/local-cache", () => ({ default: {
  getPreference: () => structuredClone(mocks.preference),
  setPreference: (key: keyof LocalPreference, value: never) => { mocks.preference[key] = value },
  setAllPreference: (value: LocalPreference) => { mocks.preference = structuredClone(value) },
  hasLoginWithBackend: () => Boolean(mocks.preference.local_id && mocks.preference.token && mocks.preference.serial),
}}))
vi.mock("~/utils/basic/time", () => ({ default: {
  SECOND: 1000, MINUTE: 60000,
  getTime: () => Date.now(), getLocalTime: () => Date.now(),
  getBasicStampWhileAdding: () => ({ insertedStamp: Date.now(), updatedStamp: Date.now() }),
  isWithinMillis: (stamp: number, ms: number) => stamp > 0 && Date.now() - stamp < ms,
  setDiff: vi.fn(),
}}))
vi.mock("~/utils/liu-env", () => ({ default: { hasBackend: () => true } }))
vi.mock("~/utils/debug/liu-console", () => ({ default: { sendMessage: vi.fn(), setUserTagsCtx: vi.fn() } }))
vi.mock("~/hooks/stores/useNetworkStore", () => ({ useNetworkStore: () => mocks.network }))
vi.mock("~/routes/liu-router", () => ({ useRouteAndLiuRouter: () => mocks.rr }))
vi.mock("~/hooks/useVueUse", async () => {
  const { useThrottleFn } = await import("@vueuse/core")
  return {
    useThrottleFn: (fn: () => void, ms: number) => mocks.autoStart ? useThrottleFn(fn, ms) : () => {},
    useDocumentVisibility: () => ref("visible"),
    usePageLeave: () => ref(false), useWindowFocus: () => ref(true),
    useIdle: () => ({ idle: ref(false) }),
  }
})
vi.mock("./tools/requests", () => ({
  fetchHelloWorld: mocks.fetchHelloWorld,
  fetchUserEnter: mocks.fetchUserEnter,
  fetchLatestUser: vi.fn(),
}))
vi.mock("./tools/after-getting-user-data", () => ({ afterGettingUserData: mocks.afterGettingUserData }))
vi.mock("~/components/custom-ui", () => ({ default: { showModal: mocks.showModal } }))
vi.mock("~/hooks/stores/useSystemStore", () => ({
  useSystemStore: () => ({ setTheme() {}, setLanguage() {} }),
}))
vi.mock("./tools/logout", () => ({ logout: mocks.logout }))
vi.mock("./CloudFiler", () => ({ CloudFiler: {
  notify: mocks.notify, imageFromCloudToStore: mocks.imageFromCloudToStore,
}}))
vi.mock("./pre-download", () => ({
  resumePreDownloadAfterUserEnter: mocks.preDownloadResume,
  resetPreDownloadProgress: mocks.resetPreDownloadProgress,
}))
vi.mock("./tools/some-funcs", () => ({ getUser: vi.fn() }))

import { db } from "~/utils/db"
import { hydrateCloudUser } from "./tools/cloud-into-db"
import { getLocalFoundation } from "./tools/local-foundation"
import { useGlobalStateStore } from "~/hooks/stores/useGlobalStateStore"
import { useWorkspaceStore } from "~/hooks/stores/useWorkspaceStore"
import { waitEnterIntoApp } from "~/hooks/useEnterIntoApp"

const serverData: UserSettingsAPI.Res_Enter = {
  theme: "light", language: "zh-Hans", email: "cloud@example.com",
  spaceMemberList: [{
    memberId: "member-1", member_oState: "OK", member_name: "Cloud name",
    spaceId: "space-1", spaceType: "ME", space_oState: "OK", space_owner: "user-1",
    space_name: "Cloud workspace",
  }],
}

const teamData: UserSettingsAPI.Res_Enter = {
  ...serverData,
  spaceMemberList: [...serverData.spaceMemberList, {
    ...serverData.spaceMemberList[0], memberId: "team-member", spaceId: "team-1",
    spaceType: "TEAM", space_owner: "another-user",
  }],
}

let scope: EffectScope | undefined
beforeEach(async () => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  mocks.preference = {
    local_id: "user-1", token: "token", serial: "serial", client_key: "key",
    theme: "dark", language: "zh-Hans", loginStamp: 1,
    loadEditStamp: 500, preDownloadCheckpoint: { spaceId: "space-1", lastItemStamp: 400 },
    preDownloadCreateFirstDone: ["space-1"],
  }
  mocks.network = reactive({ level: ref(2) })
  mocks.rr = {
    route: reactive({ name: "index", meta: {}, params: {}, query: {} }),
    router: { isReady: () => Promise.resolve() },
  } as unknown as RouteAndLiuRouter
  mocks.fetchHelloWorld.mockResolvedValue({ code: "0000", data: { stamp: Date.now() } })
  mocks.fetchUserEnter.mockResolvedValue({ code: "0000", data: structuredClone(serverData) })
  mocks.afterGettingUserData.mockResolvedValue(true)
  mocks.showModal.mockResolvedValue(undefined)
  mocks.imageFromCloudToStore.mockReturnValue({ useCloud: true, image: undefined })
  mocks.resetPreDownloadProgress.mockImplementation((spaceId: string) => {
    delete mocks.preference.loadEditStamp
    delete mocks.preference.preDownloadCreateFirstDone
    mocks.preference.preDownloadCheckpoint = { spaceId, awaitingUserEnter: true }
  })
  mocks.preDownloadResume.mockImplementation(() => {
    const cp = mocks.preference.preDownloadCheckpoint
    if(cp?.awaitingUserEnter) delete cp.awaitingUserEnter
  })
  await db.open()
  await Promise.all(db.tables.map(table => table.clear()))
})
afterEach(() => {
  scope?.stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function bus(autoStart = false) {
  // Each startup test has a fresh scheduler, while using real Dexie transactions.
  vi.resetModules()
  mocks.autoStart = autoStart
  const { CloudEventBus } = await import("./CloudEventBus")
  scope = effectScope()
  scope.run(() => CloudEventBus.init())
  return CloudEventBus
}

function useStartupClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
}

function goTo(name: string, meta = {}, params = {}) {
  Object.assign(mocks.rr.route, { name, meta, params })
}

async function seedFoundation() {
  expect(await hydrateCloudUser("user-1", serverData)).toBe(true)
  mocks.notify.mockClear()
}

async function seedLocalData() {
  // These stores are deliberately outside the recovery transaction.
  for(const name of ["drafts", "contents", "upload_tasks", "collections"]) {
    await db.table(name).put({ _id: `${name}-local`, title: "unsynced", user: "user-1" })
  }
}

async function expectLocalData() {
  for(const name of ["drafts", "contents", "upload_tasks", "collections"]) {
    expect(await db.table(name).get(`${name}-local`)).toEqual({
      _id: `${name}-local`, title: "unsynced", user: "user-1",
    })
  }
}

describe("local account hydration", () => {
  it("detects partial foundation loss and preserves local edits and pending work", async () => {
    await seedFoundation()
    await seedLocalData()
    await db.workspaces.update("space-1", { name: "Unsynced workspace" })
    await db.members.delete("member-1")
    expect((await getLocalFoundation("user-1")).personalReady).toBe(false)
    expect(await hydrateCloudUser("user-1", serverData, { onlyMissing: true })).toBe(true)
    expect((await getLocalFoundation("user-1")).personalReady).toBe(true)
    expect((await db.workspaces.get("space-1"))?.name).toBe("Unsynced workspace")
    await expectLocalData()
  })

  it("checks the requested team workspace as well as the personal workspace", async () => {
    await seedFoundation()
    expect(await getLocalFoundation("user-1", "missing-team")).toEqual({
      personalReady: true, workspaceReady: false,
    })
    expect(await getLocalFoundation("other-user")).toEqual({
      personalReady: false, workspaceReady: false,
    })
  })

  it("rolls back all foundation writes and schedules no files after a write failure", async () => {
    const rejectWrite = () => { throw new Error("disk write failed") }
    db.members.hook("creating", rejectWrite)
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await hydrateCloudUser("user-1", serverData)).toBe(false)
      expect(await db.users.count()).toBe(0)
      expect(await db.workspaces.count()).toBe(0)
      expect(await db.members.count()).toBe(0)
      expect(mocks.notify).not.toHaveBeenCalled()
    } finally {
      db.members.hook("creating").unsubscribe(rejectWrite)
      warning.mockRestore()
    }
  })

  it("does not write after cancellation", async () => {
    const controller = new AbortController()
    controller.abort()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(await hydrateCloudUser("user-1", serverData, { signal: controller.signal })).toBe(false)
    expect(await db.users.count()).toBe(0)
  })

  it("handles cancellation after the native transaction has started committing", async () => {
    const controller = new AbortController()
    const abortDuringCommit = () => {
      const transaction = Dexie.currentTransaction
      if(!transaction) throw new Error("Missing test transaction")
      const abort = vi.spyOn(transaction, "abort").mockImplementation(() => {
        throw new DOMException("The transaction is committing", "InvalidStateError")
      })
      controller.abort()
      expect(abort).toHaveBeenCalledOnce()
    }
    db.members.hook("creating", abortDuringCommit)
    try {
      expect(await hydrateCloudUser("user-1", serverData, { signal: controller.signal })).toBe(true)
      expect((await getLocalFoundation("user-1")).personalReady).toBe(true)
    } finally {
      db.members.hook("creating").unsubscribe(abortDuringCommit)
    }
  })
})

describe("cloud startup recovery", () => {
  it("restores an empty DB with retained credentials before waiting for a workspace", async () => {
    await seedLocalData()
    const cloud = await bus()
    await cloud.retryStartup()
    expect((await getLocalFoundation("user-1")).personalReady).toBe(true)
    expect(useWorkspaceStore()).toMatchObject({ userId: "user-1", spaceId: "space-1", memberId: "member-1" })
    expect(cloud.getSyncNum().value).toBe(1)
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
    expect(mocks.preference).toMatchObject({ token: "token", client_key: "key", theme: "dark", loginStamp: 1 })
    expect(mocks.preference.loadEditStamp).toBeUndefined()
    expect(mocks.preference.preDownloadCreateFirstDone).toBeUndefined()
    expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1" })
    expect(mocks.preDownloadResume).toHaveBeenCalledOnce()
    await expectLocalData()
  })

  it("repairs a missing member even when the workspace store has already initialized", async () => {
    await seedFoundation()
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    await refreshSpace(useWorkspaceStore(), mocks.rr.route)
    await db.members.delete("member-1")
    const cloud = await bus()
    await cloud.retryStartup()
    expect((await getLocalFoundation("user-1")).personalReady).toBe(true)
    expect(useWorkspaceStore().memberId).toBe("member-1")
    expect(cloud.getSyncNum().value).toBe(1)
  })

  it("keeps usable cached workspaces available offline", async () => {
    await seedFoundation()
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    await refreshSpace(useWorkspaceStore(), mocks.rr.route)
    mocks.network.level = 0
    const cloud = await bus()
    const preference = structuredClone(mocks.preference)
    await cloud.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
    expect(useWorkspaceStore().spaceId).toBe("space-1")
    expect(mocks.preference).toEqual(preference)
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
  })

  it("calibrates the login-page clock without attempting cache recovery", async () => {
    mocks.rr.route.meta.inApp = false
    const cloud = await bus()
    await cloud.retryStartup()
    expect(mocks.fetchHelloWorld).toHaveBeenCalledOnce()
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
    expect(mocks.resetPreDownloadProgress).not.toHaveBeenCalled()
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
  })

  it("can retry after the time-calibration service fails", async () => {
    const cloud = await bus()
    mocks.fetchHelloWorld.mockResolvedValueOnce({ code: "B0001" })
    await cloud.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(1)
  })

  it("allows an offline startup to recover when the connection returns", async () => {
    useStartupClock()
    mocks.network.level = 0
    const cloud = await bus(true)
    await vi.waitFor(() => expect(useGlobalStateStore().startupRecovery).toBe("failed"))
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
    expect(mocks.preference.token).toBe("token")
    await vi.advanceTimersByTimeAsync(1000)
    mocks.network.level = 2
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(1))
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
  })

  it("starts recovery when an app route is entered during the startup throttle interval", async () => {
    useStartupClock()
    goTo("landing", { inApp: false })
    const cloud = await bus(true)
    await vi.waitFor(() => expect(mocks.fetchHelloWorld).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
    goTo("index")
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(1))
  })

  it("uses fresh login data when entering the app and on the first background sync", async () => {
    useStartupClock()
    await seedFoundation()
    goTo("login", { inApp: false })
    const routerReady = vi.spyOn(mocks.rr.router, "isReady")
    const cloud = await bus(true)
    await vi.waitFor(() => expect(mocks.fetchHelloWorld).toHaveBeenCalledOnce())
    cloud.justLogged()
    goTo("index")
    await nextTick()
    expect(routerReady).toHaveBeenCalledOnce()
    expect(cloud.getSyncNum().value).toBe(1)
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(2))
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
  })

  it("switches cached workspaces without advancing syncNum during the cloud cooldown", async () => {
    useStartupClock()
    expect(await hydrateCloudUser("user-1", teamData)).toBe(true)
    const cloud = await bus(true)
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(1))

    goTo("collaborative-index", {}, { workspaceId: "team-1" })
    await vi.waitFor(() => expect(useWorkspaceStore().spaceId).toBe("team-1"))
    goTo("index")
    await vi.waitFor(() => expect(useWorkspaceStore().spaceId).toBe("space-1"))
    await vi.advanceTimersByTimeAsync(1000)

    expect(cloud.getSyncNum().value).toBe(1)
    expect(mocks.fetchUserEnter).toHaveBeenCalledOnce()
  })

  it("queues app entry when the landing page is still calibrating the clock", async () => {
    useStartupClock()
    goTo("landing", { inApp: false })
    let finishCalibration: (() => void) | undefined
    mocks.fetchHelloWorld.mockImplementationOnce(() => new Promise(resolve => {
      finishCalibration = () => resolve({ code: "0000", data: { stamp: Date.now() } })
    }))
    const cloud = await bus(true)
    await vi.waitFor(() => expect(finishCalibration).toBeDefined())
    await vi.advanceTimersByTimeAsync(4000)
    goTo("index")
    await nextTick()
    expect(mocks.fetchUserEnter).not.toHaveBeenCalled()
    finishCalibration?.()
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(1))
  })

  it.each(["return", "throw"])("initializes a healthy cache when calibration fails via %s", async kind => {
    await seedFoundation()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    if(kind === "throw") mocks.fetchHelloWorld.mockRejectedValueOnce(new Error("calibration failed"))
    else mocks.fetchHelloWorld.mockResolvedValueOnce({ code: "B0001" })
    const cloud = await bus()
    const preference = structuredClone(mocks.preference)
    expect(useWorkspaceStore().spaceId).toBeFalsy()
    await cloud.retryStartup()
    expect(useWorkspaceStore().spaceId).toBe("space-1")
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(1)
    expect(mocks.resetPreDownloadProgress).not.toHaveBeenCalled()
    expect(mocks.preference).toEqual(preference)
  })

  it("recovers an uncached team during the cloud cooldown and preserves personal preload progress", async () => {
    useStartupClock()
    await seedFoundation()
    const cloud = await bus(true)
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(1))
    const preference = structuredClone(mocks.preference)
    mocks.fetchUserEnter.mockResolvedValue({ code: "0000", data: teamData })

    goTo("collaborative-index", {}, { workspaceId: "team-1" })
    await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(2))
    expect(useWorkspaceStore().spaceId).toBe("team-1")
    expect(mocks.fetchUserEnter).toHaveBeenCalledTimes(2)
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
    expect(mocks.resetPreDownloadProgress).not.toHaveBeenCalled()
    expect(mocks.preference).toEqual(preference)
  })

  it.each([true, false])("redirects an inaccessible team and starts home without a failure overlay (personal ready: %s)", async personalReady => {
    useStartupClock()
    if(personalReady) await seedFoundation()
    goTo("collaborative-index", {}, { workspaceId: "team-unavailable" })
    const real = await vi.importActual<typeof import("./tools/after-getting-user-data")>("./tools/after-getting-user-data")
    mocks.afterGettingUserData.mockImplementation(real.afterGettingUserData)
    mocks.rr.router.goHome = () => { goTo("index") }
    const recoveryStates: string[] = []
    const state = useGlobalStateStore()
    const stop = state.$subscribe(() => recoveryStates.push(state.startupRecovery), { flush: "sync" })
    let dismissModal: (() => void) | undefined
    mocks.showModal.mockImplementationOnce(() => new Promise<void>(resolve => {
      dismissModal = resolve
      expect(state.startupRecovery).toBe("idle")
    }))
    try {
      const cloud = await bus(true)
      await vi.waitFor(() => expect(dismissModal).toBeDefined())
      expect(mocks.rr.route.name).toBe("collaborative-index")
      expect(recoveryStates).toContain("restoring")
      expect(state.startupRecovery).toBe("idle")
      dismissModal?.()
      await vi.waitFor(() => expect(cloud.getSyncNum().value).toBe(1))
      expect(mocks.rr.route.name).toBe("index")
      expect(useWorkspaceStore().spaceId).toBe("space-1")
      expect(recoveryStates).not.toContain("failed")
      expect(state.startupRecovery).toBe("idle")
      expect(mocks.resetPreDownloadProgress).toHaveBeenCalledTimes(personalReady ? 0 : 1)
      expect(mocks.preDownloadResume).toHaveBeenCalledOnce()
      expect(mocks.fetchUserEnter).toHaveBeenCalledTimes(2)
    } finally {
      stop()
    }
  })

  it.each(["B0001", "F0002", "E4009"])("preserves credentials and checkpoints after %s and permits retry", async code => {
    const cloud = await bus()
    const preference = structuredClone(mocks.preference)
    mocks.fetchUserEnter.mockResolvedValueOnce({ code })
    await cloud.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    expect(cloud.getSyncNum().value).toBe(0)
    expect(mocks.preference).toEqual(preference)
    expect(mocks.logout).not.toHaveBeenCalled()
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(1)
  })

  it("only logs out on confirmed expired credentials", async () => {
    const cloud = await bus()
    mocks.fetchUserEnter.mockResolvedValueOnce({ code: "E4003" })
    await cloud.retryStartup()
    expect(mocks.logout).toHaveBeenCalledOnce()
    expect(cloud.getSyncNum().value).toBe(0)
    expect(mocks.resetPreDownloadProgress).not.toHaveBeenCalled()
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
  })

  it("retains rotated credentials even if subsequent local recovery needs a retry", async () => {
    const cloud = await bus()
    mocks.fetchUserEnter.mockResolvedValueOnce({ code: "0000", data: {
      ...serverData, new_serial: "new-serial", new_token: "new-token",
    } })
    mocks.afterGettingUserData.mockResolvedValueOnce(false)
    await cloud.retryStartup()
    expect(mocks.preference).toMatchObject({ token: "new-token", serial: "new-serial" })
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1", awaitingUserEnter: true })
    expect(mocks.preDownloadResume).not.toHaveBeenCalled()
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(1)
    expect(mocks.resetPreDownloadProgress).toHaveBeenCalledOnce()
    expect(mocks.preDownloadResume).toHaveBeenCalledOnce()
  })

  it("ignores a response for credentials that changed during the request", async () => {
    const cloud = await bus()
    mocks.fetchUserEnter.mockImplementationOnce(async () => {
      mocks.preference = { local_id: "other-user", token: "other", serial: "other" }
      return { code: "0000", data: serverData }
    })
    await cloud.retryStartup()
    expect(await db.users.count()).toBe(0)
    expect(mocks.preference.local_id).toBe("other-user")
    expect(mocks.resetPreDownloadProgress).not.toHaveBeenCalled()
  })

  it("keeps healthy cached startup unchanged and reuses the user-enter interval", async () => {
    await seedFoundation()
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    await refreshSpace(useWorkspaceStore(), mocks.rr.route)
    const preference = structuredClone(mocks.preference)
    const cloud = await bus()
    await cloud.retryStartup()
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(2)
    expect(mocks.fetchUserEnter).toHaveBeenCalledOnce()
    expect(mocks.resetPreDownloadProgress).not.toHaveBeenCalled()
    expect(mocks.preference).toEqual(preference)
  })

  it("releases the startup lock after a thrown response/decryption error", async () => {
    const cloud = await bus()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.fetchUserEnter.mockRejectedValueOnce(new Error("invalid response"))
    await cloud.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(1)
  })

  it("bounds a hung request without AbortSignal.timeout, ignores its late result, and retries", async () => {
    const cloud = await bus()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let resolveRequest!: (value: unknown) => void
    let signal!: AbortSignal
    mocks.fetchUserEnter.mockImplementationOnce((opt: { signal: AbortSignal }) => {
      signal = opt.signal
      return new Promise(resolve => { resolveRequest = resolve })
    })
    const running = cloud.retryStartup()
    for(let i = 0; i < 100 && !resolveRequest; i++) await new Promise(resolve => setImmediate(resolve))
    expect(resolveRequest).toBeDefined()
    await vi.advanceTimersByTimeAsync(15000)
    await running
    expect(signal.aborted).toBe(true)
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    resolveRequest({ code: "0000", data: serverData })
    await Promise.resolve()
    expect(await db.users.count()).toBe(0)
    await cloud.retryStartup()
    expect(cloud.getSyncNum().value).toBe(1)
  })

  it("persists pre-download reset intent before committing hydrated tables so a late failure still refills history", async () => {
    const cloud = await bus()
    const { db: freshDb } = await import("~/utils/db")
    let resetBeforeHydrateWrite = false
    const checkBeforeWrite = () => {
      resetBeforeHydrateWrite = mocks.resetPreDownloadProgress.mock.calls.length === 1
        && mocks.preference.preDownloadCreateFirstDone === undefined
        && mocks.preference.loadEditStamp === undefined
        && mocks.preference.preDownloadCheckpoint?.awaitingUserEnter === true
    }
    freshDb.users.hook("creating", checkBeforeWrite)
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    mocks.afterGettingUserData.mockRejectedValueOnce(new Error("post-hydrate failure"))
    try {
      await cloud.retryStartup()
    } finally {
      freshDb.users.hook("creating").unsubscribe(checkBeforeWrite)
      warning.mockRestore()
    }

    expect(resetBeforeHydrateWrite).toBe(true)
    expect((await getLocalFoundation("user-1")).personalReady).toBe(true)
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    expect(mocks.preference.preDownloadCreateFirstDone).toBeUndefined()
    expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1", awaitingUserEnter: true })
    expect(mocks.preDownloadResume).not.toHaveBeenCalled()

    // Simulate a page reload after hydration already committed: startupRecovery starts idle,
    // but awaitingUserEnter keeps recovery active until user-enter succeeds.
    useGlobalStateStore().startupRecovery = "idle"
    const reloaded = await bus()
    mocks.fetchUserEnter.mockResolvedValueOnce({ code: "B0001" })
    await reloaded.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    expect(mocks.preDownloadResume).not.toHaveBeenCalled()

    await reloaded.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("idle")
    expect(reloaded.getSyncNum().value).toBe(1)
    expect(mocks.preDownloadResume).toHaveBeenCalledOnce()
    expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1" })
  })

  it("keeps recovery status and retry controls visible when retrying an incomplete recovery fails again", async () => {
    const cloud = await bus()
    mocks.afterGettingUserData.mockResolvedValueOnce(false)
    await cloud.retryStartup()
    expect((await getLocalFoundation("user-1")).workspaceReady).toBe(true)
    expect(useGlobalStateStore().startupRecovery).toBe("failed")
    expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1", awaitingUserEnter: true })

    const recoveryStates: string[] = []
    const state = useGlobalStateStore()
    const stop = state.$subscribe(() => recoveryStates.push(state.startupRecovery), { flush: "sync" })
    try {
      mocks.fetchUserEnter.mockResolvedValueOnce({ code: "B0001" })
      await cloud.retryStartup()
      expect(recoveryStates).toEqual(["restoring", "failed"])
      expect(state.startupRecovery).toBe("failed")
      expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1", awaitingUserEnter: true })
      expect(mocks.preDownloadResume).not.toHaveBeenCalled()

      mocks.network.level = 0
      await cloud.retryStartup()
      expect(state.startupRecovery).toBe("failed")

      mocks.network.level = 2
      await cloud.retryStartup()
      expect(state.startupRecovery).toBe("idle")
      expect(cloud.getSyncNum().value).toBe(1)
      expect(mocks.preDownloadResume).toHaveBeenCalledOnce()
      expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1" })
    } finally {
      stop()
    }
  })

  it("preserves failed team recovery on retry, but clears it when navigating offline to a healthy home", async () => {
    useStartupClock()
    await seedFoundation()
    goTo("collaborative-index", {}, { workspaceId: "team-1" })
    mocks.fetchUserEnter.mockResolvedValue({ code: "0000", data: teamData })
    mocks.afterGettingUserData.mockResolvedValueOnce(false)
    const cloud = await bus(true)
    await vi.waitFor(() => expect(useGlobalStateStore().startupRecovery).toBe("failed"))
    expect((await getLocalFoundation("user-1", "team-1")).workspaceReady).toBe(true)

    mocks.fetchUserEnter.mockResolvedValueOnce({ code: "B0001" })
    await cloud.retryStartup()
    expect(useGlobalStateStore().startupRecovery).toBe("failed")

    mocks.network.level = 0
    goTo("index")
    await vi.waitFor(() => expect(useGlobalStateStore().startupRecovery).toBe("idle"))
    expect(useWorkspaceStore().spaceId).toBe("space-1")
  })

  it("preserves the active team workspace during forced recovery refresh on checkWorkspace: false routes", async () => {
    expect(await hydrateCloudUser("user-1", teamData)).toBe(true)
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    goTo("collaborative-index", {}, { workspaceId: "team-1" })
    await refreshSpace(useWorkspaceStore(), mocks.rr.route)
    expect(useWorkspaceStore()).toMatchObject({ spaceId: "team-1", isCollaborative: true, memberId: "team-member" })

    goTo("thread-detail", { checkWorkspace: false })
    await db.members.delete("member-1")
    mocks.fetchUserEnter.mockResolvedValue({ code: "0000", data: teamData })
    const cloud = await bus()
    await cloud.retryStartup()

    expect((await getLocalFoundation("user-1")).personalReady).toBe(true)
    expect(useWorkspaceStore()).toMatchObject({
      spaceId: "team-1",
      isCollaborative: true,
      memberId: "team-member",
    })
  })
})

describe("workspace refresh guards", () => {
  it("keeps personal initialization on checkWorkspace: false routes when no workspace is set yet", async () => {
    vi.resetModules()
    await seedFoundation()
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    goTo("thread-detail", { checkWorkspace: false })
    await refreshSpace(useWorkspaceStore(), mocks.rr.route)
    expect(useWorkspaceStore()).toMatchObject({
      spaceId: "space-1",
      isCollaborative: false,
      memberId: "member-1",
    })
  })

  it("discards a stale personal refresh after switching to a team workspace", async () => {
    vi.resetModules()
    expect(await hydrateCloudUser("user-1", teamData)).toBe(true)
    const { db: freshDb } = await import("~/utils/db")
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    const store = useWorkspaceStore()

    let releaseStaleRead!: () => void
    const realUsersGet = freshDb.users.get.bind(freshDb.users)
    const usersGetSpy = vi.spyOn(freshDb.users, "get").mockImplementationOnce(((...args: Parameters<typeof realUsersGet>) => {
      return new Promise<void>(resolve => { releaseStaleRead = resolve })
        .then(() => realUsersGet(...args))
    }) as typeof realUsersGet)

    goTo("index")
    const stalePersonal = refreshSpace(store, mocks.rr.route)
    await vi.waitFor(() => expect(releaseStaleRead).toBeDefined())

    goTo("collaborative-index", {}, { workspaceId: "team-1" })
    await refreshSpace(store, mocks.rr.route)
    expect(store).toMatchObject({ spaceId: "team-1", isCollaborative: true, memberId: "team-member" })

    releaseStaleRead()
    await stalePersonal
    usersGetSpy.mockRestore()

    expect(store).toMatchObject({ spaceId: "team-1", isCollaborative: true, memberId: "team-member" })
  })

  it("discards a stale missing-workspace refresh after switching back to personal space", async () => {
    vi.resetModules()
    await seedFoundation()
    const { db: freshDb } = await import("~/utils/db")
    const { refreshSpace } = await import("~/utils/system/tools/init-space")
    const store = useWorkspaceStore()

    let releaseMissingRead!: () => void
    const realWorkspacesGet = freshDb.workspaces.get.bind(freshDb.workspaces)
    const workspacesGetSpy = vi.spyOn(freshDb.workspaces, "get").mockImplementationOnce(((...args: Parameters<typeof realWorkspacesGet>) => {
      return new Promise<void>(resolve => { releaseMissingRead = resolve })
        .then(() => realWorkspacesGet(...args))
    }) as typeof realWorkspacesGet)

    goTo("collaborative-index", {}, { workspaceId: "team-missing" })
    const staleMissing = refreshSpace(store, mocks.rr.route)
    await vi.waitFor(() => expect(releaseMissingRead).toBeDefined())

    goTo("index")
    await refreshSpace(store, mocks.rr.route)
    expect(store).toMatchObject({ spaceId: "space-1", isCollaborative: false, memberId: "member-1" })

    releaseMissingRead()
    await staleMissing
    workspacesGetSpy.mockRestore()

    expect(store).toMatchObject({ spaceId: "space-1", isCollaborative: false, memberId: "member-1" })
  })

  it("invalidates a stale personal refresh via generation when navigating to a checkWorkspace: false route", async () => {
    vi.resetModules()
    expect(await hydrateCloudUser("user-1", teamData)).toBe(true)
    const { db: freshDb } = await import("~/utils/db")
    const { initSpace, refreshSpace } = await import("~/utils/system/tools/init-space")
    const store = useWorkspaceStore()

    goTo("collaborative-index", {}, { workspaceId: "team-1" })
    await refreshSpace(store, mocks.rr.route)
    expect(store).toMatchObject({ spaceId: "team-1", isCollaborative: true, memberId: "team-member" })

    scope = effectScope()
    scope.run(() => initSpace(store))

    let releaseStaleRead!: () => void
    const realUsersGet = freshDb.users.get.bind(freshDb.users)
    const usersGetSpy = vi.spyOn(freshDb.users, "get").mockImplementationOnce(((...args: Parameters<typeof realUsersGet>) => {
      return new Promise<void>(resolve => { releaseStaleRead = resolve })
        .then(() => realUsersGet(...args))
    }) as typeof realUsersGet)

    // Pass an immutable route snapshot so only generation invalidation can reject the stale write.
    const personalSnapshot = { name: "index", meta: {}, params: {}, query: {} } as unknown as RouteAndLiuRouter["route"]
    const stalePersonal = refreshSpace(store, personalSnapshot)
    await vi.waitFor(() => expect(releaseStaleRead).toBeDefined())

    goTo("thread-detail", { checkWorkspace: false })
    await nextTick()

    releaseStaleRead()
    await stalePersonal
    usersGetSpy.mockRestore()

    expect(store).toMatchObject({ spaceId: "team-1", isCollaborative: true, memberId: "team-member" })
  })

  it("does not cancel an in-flight preserved personal refresh when moving between checkWorkspace: false routes", async () => {
    vi.resetModules()
    await seedFoundation()
    const { db: freshDb } = await import("~/utils/db")
    const { initSpace, refreshSpace } = await import("~/utils/system/tools/init-space")
    const store = useWorkspaceStore()

    goTo("index")
    await refreshSpace(store, mocks.rr.route)
    expect(store).toMatchObject({ spaceId: "space-1", isCollaborative: false })

    scope = effectScope()
    scope.run(() => initSpace(store))

    goTo("thread-detail", { checkWorkspace: false })
    await nextTick()
    await freshDb.workspaces.update("space-1", { name: "Restored personal name" })

    let releasePreservedRead!: () => void
    const realUsersGet = freshDb.users.get.bind(freshDb.users)
    const usersGetSpy = vi.spyOn(freshDb.users, "get").mockImplementationOnce(((...args: Parameters<typeof realUsersGet>) => {
      return new Promise<void>(resolve => { releasePreservedRead = resolve })
        .then(() => realUsersGet(...args))
    }) as typeof realUsersGet)

    const preservedRefresh = refreshSpace(store, mocks.rr.route)
    await vi.waitFor(() => expect(releasePreservedRead).toBeDefined())

    goTo("thread-edit", { checkWorkspace: false })
    await nextTick()

    releasePreservedRead()
    await preservedRefresh
    usersGetSpy.mockRestore()

    expect(store.spaceId).toBe("space-1")
    expect(store.isCollaborative).toBe(false)
    expect(store.currentSpace?.name).toBe("Restored personal name")
  })
})

describe("workspace entry wait", () => {
  it("times out and cleans up, then lets a fresh wait observe readiness", async () => {
    vi.useFakeTimers()
    const waiting = waitEnterIntoApp(mocks.rr, 100)
    await vi.advanceTimersByTimeAsync(100)
    expect(await waiting).toBe(false)
    const retry = waitEnterIntoApp(mocks.rr, 100)
    useWorkspaceStore().spaceId = "space-1"
    expect(await retry).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
