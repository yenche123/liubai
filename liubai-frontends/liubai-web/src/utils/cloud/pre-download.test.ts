import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { LocalPreference } from "~/utils/system/tools/types"

const mocks = vi.hoisted(() => ({ preference: {} as LocalPreference, request: vi.fn() }))
vi.mock("./CloudMerger", () => ({ CloudMerger: { request: mocks.request } }))
vi.mock("~/utils/system/local-cache", () => ({ default: {
  getPreference: () => structuredClone(mocks.preference),
  setPreference: (key: keyof LocalPreference, value: never) => { mocks.preference[key] = value },
  setAllPreference: (value: LocalPreference) => { mocks.preference = structuredClone(value) },
  hasLoginWithBackend: () => Boolean(mocks.preference.local_id && mocks.preference.token && mocks.preference.serial),
}}))
vi.mock("~/utils/basic/time", () => ({ default: { getTime: () => Date.now() } }))
vi.mock("~/utils/basic/val-tool", () => ({ default: {
  waitMilli: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
}}))
vi.mock("~/hooks/useVueUse", () => ({ useDocumentVisibility: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.useFakeTimers()
  mocks.preference = {
    local_id: "user-1", token: "token", serial: "serial", client_key: "key",
    theme: "dark", loginStamp: 1, loadEditStamp: 500,
    preDownloadCheckpoint: { spaceId: "space-1", lastItemStamp: 400 },
    preDownloadCreateFirstDone: ["space-1"],
  }
  mocks.request.mockResolvedValue([])
})
afterEach(() => vi.useRealTimers())

it("restarts CREATE_FIRST at the beginning while retaining credentials and preferences", async () => {
  const { resetPreDownloadProgress, resumePreDownloadAfterUserEnter } = await import("./pre-download")
  resetPreDownloadProgress("space-1")
  expect(mocks.preference).toEqual({
    local_id: "user-1", token: "token", serial: "serial", client_key: "key",
    theme: "dark", loginStamp: 1, preDownloadCheckpoint: { spaceId: "space-1", awaitingUserEnter: true },
  })
  resumePreDownloadAfterUserEnter()
  await vi.advanceTimersByTimeAsync(2000)
  expect(mocks.request).toHaveBeenCalledExactlyOnceWith({
    taskType: "content_list", spaceId: "space-1", loadType: "CREATE_FIRST",
  })
  expect(mocks.preference.preDownloadCheckpoint).toBeUndefined()
  expect(mocks.preference.preDownloadCreateFirstDone).toEqual(["space-1"])
})

it.each(["CREATE_FIRST", "EDIT_FIRST"] as const)("discards stale %s progress from an in-flight request", async loadType => {
  const {
    resetPreDownloadProgress, preDownloadResume, preDownloadStart, resumePreDownloadAfterUserEnter,
  } = await import("./pre-download")
  let resolveOld!: (value: unknown[]) => void
  mocks.request.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
  if(loadType === "CREATE_FIRST") preDownloadResume()
  else preDownloadStart("space-1", loadType)
  await vi.advanceTimersByTimeAsync(2000)
  expect(resolveOld).toBeDefined()
  resetPreDownloadProgress("space-1")
  resumePreDownloadAfterUserEnter()
  resolveOld([])
  await vi.advanceTimersByTimeAsync(0)
  expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1" })
  expect(mocks.preference.preDownloadCreateFirstDone).toBeUndefined()
  expect(mocks.preference.loadEditStamp).toBeUndefined()
  await vi.advanceTimersByTimeAsync(2000)
  expect(mocks.request).toHaveBeenLastCalledWith({
    taskType: "content_list", spaceId: "space-1", loadType: "CREATE_FIRST",
  })
  expect(mocks.preference.preDownloadCreateFirstDone).toEqual(["space-1"])
})

it("resumes a checkpoint after EDIT_FIRST releases the download slot", async () => {
  const { preDownloadResume, preDownloadStart } = await import("./pre-download")
  let resolveEdit!: (value: unknown[]) => void
  mocks.request.mockImplementationOnce(() => new Promise(resolve => { resolveEdit = resolve }))
  expect(preDownloadStart("space-1", "EDIT_FIRST")).toBe(true)
  await vi.advanceTimersByTimeAsync(2000)
  preDownloadResume()
  resolveEdit([])
  await vi.advanceTimersByTimeAsync(2000)
  expect(mocks.request).toHaveBeenCalledTimes(2)
  expect(mocks.request).toHaveBeenLastCalledWith({
    taskType: "content_list", spaceId: "space-1", loadType: "CREATE_FIRST", lastItemStamp: 400,
  })
})

it("keeps a reset checkpoint paused until user-enter succeeds", async () => {
  const {
    resetPreDownloadProgress, preDownloadResume, preDownloadStart, resumePreDownloadAfterUserEnter,
  } = await import("./pre-download")
  let resolveOld!: (value: unknown[]) => void
  mocks.request.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
  preDownloadStart("space-1", "EDIT_FIRST")
  await vi.advanceTimersByTimeAsync(2000)
  resetPreDownloadProgress("space-1")
  preDownloadResume()
  resolveOld([])
  await vi.advanceTimersByTimeAsync(2000)
  expect(preDownloadStart("space-1", "EDIT_FIRST")).toBe(false)
  expect(preDownloadStart("space-1", "CREATE_FIRST")).toBe(false)
  expect(mocks.request).toHaveBeenCalledTimes(1)
  expect(mocks.preference.preDownloadCheckpoint).toEqual({ spaceId: "space-1", awaitingUserEnter: true })

  resumePreDownloadAfterUserEnter()
  await vi.advanceTimersByTimeAsync(2000)
  expect(mocks.request).toHaveBeenCalledTimes(2)
})

it("discards a queued resume when the user logs out", async () => {
  const { preDownloadResume, preDownloadStart } = await import("./pre-download")
  let resolveEdit!: (value: unknown[]) => void
  mocks.request.mockImplementationOnce(() => new Promise(resolve => { resolveEdit = resolve }))
  preDownloadStart("space-1", "EDIT_FIRST")
  await vi.advanceTimersByTimeAsync(2000)
  preDownloadResume()
  delete mocks.preference.local_id
  delete mocks.preference.token
  delete mocks.preference.serial
  resolveEdit([])
  await vi.advanceTimersByTimeAsync(4000)
  expect(mocks.request).toHaveBeenCalledTimes(1)
  expect(mocks.preference.loadEditStamp).toBe(500)
})
