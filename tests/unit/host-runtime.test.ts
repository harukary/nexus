import {afterEach, describe, expect, it, vi} from "vitest";
import {HostRuntime} from "../../src/server/host-runtime.js";

function pending() {
  let finish!: () => void;
  const work = new Promise<void>(resolve => {finish = resolve;});
  return {work, finish};
}

function fixture() {
  vi.useFakeTimers();
  const service = () => ({start: vi.fn(), stop: vi.fn(async () => {})});
  const services = {
    cloud: service(), queue: service(), power: service(), cron: {start: vi.fn(), shutdown: vi.fn(async () => {})},
    maintenance: {recover: vi.fn(()=>false),completeStartup:vi.fn()},
    browser: {tick: vi.fn(async () => {}), stop: vi.fn(async () => {})},
    pollTasks: vi.fn(async () => {})
  };
  return {runtime: new HostRuntime(services), ...services};
}

describe("one listener lifetime", () => {
  afterEach(() => {vi.useRealTimers();});

  it("does not recover or dispatch if the listener never starts", async () => {
    const {runtime, maintenance, queue, cloud, pollTasks, browser} = fixture();
    await vi.advanceTimersByTimeAsync(4000);
    await runtime.stop();
    expect(runtime.accepting).toBe(false);
    expect(maintenance.recover).not.toHaveBeenCalled();
    expect(queue.start).not.toHaveBeenCalled();
    expect(cloud.start).not.toHaveBeenCalled();
    expect(pollTasks).not.toHaveBeenCalled();
    expect(browser.tick).not.toHaveBeenCalled();
    await expect(runtime.start()).rejects.toThrow("host_runtime_closed");
  });

  it("recovers before dispatch; repeated calls do not create more timers", async () => {
    const {runtime, maintenance, queue, pollTasks, browser, cron} = fixture();
    await Promise.all([runtime.start(), runtime.start()]);
    expect(runtime.accepting).toBe(true);
    expect(maintenance.recover).toHaveBeenCalledBefore(queue.start);
    expect(queue.start).toHaveBeenCalledBefore(pollTasks);
    expect(cron.start).toHaveBeenCalledTimes(1);
    expect(pollTasks).toHaveBeenCalledTimes(1);
    expect(browser.tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(pollTasks).toHaveBeenCalledTimes(2);
    expect(browser.tick).toHaveBeenCalledTimes(1);
    await runtime.stop();
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.getTimerCount()).toBe(0);
    expect(pollTasks).toHaveBeenCalledTimes(2);
    expect(browser.tick).toHaveBeenCalledTimes(1);
  });

  it("withdraws admission and waits for outstanding reconciliation before port handoff", async () => {
    const {runtime, queue, pollTasks, browser, cloud, power} = fixture();
    const pass = pending();
    pollTasks.mockReturnValueOnce(pass.work);
    await runtime.start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(pollTasks).toHaveBeenCalledTimes(1);
    const done = vi.fn();
    const drain = runtime.stop();
    expect(runtime.stop()).toBe(drain);
    void drain.then(done);
    await vi.advanceTimersByTimeAsync(4000);
    expect(runtime.accepting).toBe(false);
    for (const service of [queue, browser, cloud, power]) expect(service.stop).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    pass.finish();
    await drain;
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("contains unexpected poll rejection and tries the next scheduled pass", async () => {
    const {runtime, pollTasks} = fixture();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      pollTasks.mockRejectedValueOnce(new Error("reporting failed"));
      await runtime.start();
      await vi.advanceTimersByTimeAsync(2000);
      expect(warning).toHaveBeenCalledWith("nexus.task_poll_failed");
      expect(pollTasks).toHaveBeenCalledTimes(2);
    } finally { warning.mockRestore(); await runtime.stop(); }
  });

  it("reports a failed stop only after the remaining services drain", async () => {
    const {runtime, queue, power, cron} = fixture();
    const pass = pending();
    queue.stop.mockReturnValueOnce(pass.work);
    power.stop.mockRejectedValueOnce(new Error("power release failed"));
    await runtime.start();
    const rejected = vi.fn();
    const stopped = runtime.stop().catch(rejected);
    await vi.advanceTimersByTimeAsync(0);
    expect(cron.shutdown).toHaveBeenCalledTimes(1);
    expect(rejected).not.toHaveBeenCalled();
    pass.finish();
    await stopped;
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({message: "host_runtime_drain_failed"}));
  });

  it("keeps an update candidate closed until startup confirmation",async()=>{
    const {runtime,maintenance,cron}=fixture();
    maintenance.recover.mockReturnValueOnce(true);
    maintenance.completeStartup.mockImplementationOnce(()=>{expect(runtime.accepting).toBe(false);});
    const operation={requestId:"update",operationKind:"update" as const,scheduled:true};
    await runtime.start(operation);
    expect(maintenance.recover).toHaveBeenCalledWith(operation);
    expect(cron.start).toHaveBeenCalledBefore(maintenance.completeStartup);
    expect(runtime.accepting).toBe(true);
    await runtime.stop();
  });

  it("fences initial managed installation until the durable release receipt",async()=>{
    const {runtime,pollTasks}=fixture();
    const receipt=vi.fn(()=>{
      expect(runtime.accepting).toBe(false);
      expect(pollTasks).not.toHaveBeenCalled();
    });
    await runtime.start(null,receipt);
    expect(receipt).toHaveBeenCalledOnce();
    expect(pollTasks).toHaveBeenCalledTimes(1);
    expect(runtime.accepting).toBe(true);
    await runtime.stop();
  });

  it("does not complete an update when startup fails",async()=>{
    const {runtime,maintenance,cron}=fixture();
    maintenance.recover.mockReturnValueOnce(true);
    cron.start.mockImplementationOnce(()=>{throw new Error("startup failed");});
    await expect(runtime.start({requestId:"update",operationKind:"update",scheduled:true})).rejects.toThrow("startup failed");
    expect(runtime.accepting).toBe(false);
    expect(maintenance.completeStartup).not.toHaveBeenCalled();
    await runtime.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
