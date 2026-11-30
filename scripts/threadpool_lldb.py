"""
讀取卡住的 Shark Terminal 的 libuv threadpool 狀態（佇列、idle 計數、condvar 世代），用來判斷卡住的類型。
由 threadpool-inspect.sh 載入 lldb 執行；只讀記憶體與暫存器，不改動目標程序。

位址推自 Electron 41.7.1 arm64 的反組譯（static 變數的 symbol 已被 strip），
換 Electron 版本後 UUID 會對不上，要重新從 uv_queue_work 與 worker 的反組譯推一次。
"""
import struct

FRAMEWORK = 'Electron Framework'
FRAMEWORK_UUID = '4C4C4444-5555-3144-A15F-6CF0089F6370'
ANCHOR = 'uv_queue_work'
ANCHOR_OFFSET = 0x2988148
COND_OFFSET = 0xA7DB9A0

# 以下相對於 threadpool.c 的 static cond
MUTEX = -0x40
SLOW_PENDING_WQ = 0x30
RUN_SLOW_MESSAGE = 0x40
WQ = 0x50
IDLE_THREADS = 0x60
SLOW_RUNNING = 0x64

# struct pthread_cond_s（libpthread types_internal.h）
COND_FLAGS = 12
COND_BUSY = 16
COND_SEQ = 24

GENERATION_MASK = 0xFFFFFF00  # 低 8 位元是旗標，每次等待世代加 0x100
HALF_RANGE = 0x80000000
MAX_QUEUE = 1000


def u32(read, addr):
    return struct.unpack('<I', read(addr, 4))[0]


def u64(read, addr):
    return struct.unpack('<Q', read(addr, 8))[0]


def queue_items(read, head):
    items = []
    node = u64(read, head)
    while node != head and len(items) < MAX_QUEUE:
        items.append(node)
        node = u64(read, node)
    return items


def inspect(read, cond, workers):
    """workers：[(x0, x1)]，停在 __psynch_cvwait 的 worker 的 x0 是 condvar 位址、x1 低 32 位元是它的世代"""
    misalign = (u32(read, cond + COND_FLAGS) >> 29) & 1
    seq = [u32(read, cond + COND_SEQ + 4 * i) for i in range(3)]
    generation_l, generation_s, generation_u = (seq[1], seq[2], seq[0]) if misalign else (seq[0], seq[1], seq[2])
    masked = lambda value: value & GENERATION_MASK
    waiting = [masked(x1) for x0, x1 in workers if x0 == cond]
    return {
        'L': generation_l,
        'S': generation_s,
        'U': generation_u,
        'signal_is_noop': masked(generation_l) in (masked(generation_s), masked(generation_u)),
        'workers': len(workers),
        'waiting': waiting,
        'distances': [(masked(generation_l) - generation) & 0xFFFFFFFF for generation in waiting],
        'idle_threads': u32(read, cond + IDLE_THREADS),
        'slow_running': u32(read, cond + SLOW_RUNNING),
        'wq': len(queue_items(read, cond + WQ)),
        'slow_pending': len(queue_items(read, cond + SLOW_PENDING_WQ)),
        'layout_ok': u64(read, cond + COND_BUSY) in (0, cond + MUTEX),
    }


def verdict(state):
    waiting_all = state['workers'] > 0 and len(state['waiting']) == state['workers']
    if not state['layout_ok']:
        return '記憶體佈局對不上，以下數值不可信'
    if state['wq'] == 0:
        return '佇列是空的：若此時仍卡住，問題在完成通知，不是 worker 叫不醒'
    if not waiting_all:
        return '佇列有工作，但有 worker 正在執行：是 worker 被佔住，或只是取樣瞬間'
    if state['idle_threads'] == 0:
        return '佇列有工作、worker 全睡著，但 idle_threads 為 0：libuv 因此不送 signal'
    if state['signal_is_noop'] and max(state['distances']) >= HALF_RANGE:
        return '佇列有工作、worker 全睡著，signal 失效且世代差達半圈：與 libuv #5280 的描述相符'
    if state['signal_is_noop']:
        return '佇列有工作、worker 全睡著，signal 在 userspace 就返回（L==U 或 L==S）：condvar 狀態異常'
    return '佇列有工作、worker 全睡著：signal 沒有叫醒 worker，但不是 #5280 描述的狀態'


def report(state):
    as_hex = lambda values: [hex(value) for value in values]
    return '\n'.join([
        '結論（兩次取樣一致才算數）：' + verdict(state),
        'condvar  L={} S={} U={} signal_is_noop={}'.format(
            hex(state['L']), hex(state['S']), hex(state['U']), state['signal_is_noop']),
        'worker   總數={} 等待中={} 世代={} 與 L 的差={}'.format(
            state['workers'], len(state['waiting']), as_hex(state['waiting']), as_hex(state['distances'])),
        'libuv    idle_threads={idle_threads} slow_running={slow_running} wq={wq} slow_pending={slow_pending}'.format(**state),
        'layout   {}'.format('符合' if state['layout_ok'] else '不符'),
    ])


def threadpool_command(debugger, command, result, internal_dict):
    import lldb

    target = debugger.GetSelectedTarget()
    process = target.GetProcess()
    if not process.IsValid() or process.GetState() != lldb.eStateStopped:
        result.SetError('沒有附加到程序')
        return
    framework = next((m for m in target.module_iter() if m.GetFileSpec().GetFilename() == FRAMEWORK), None)
    if framework is None or framework.GetUUIDString() != FRAMEWORK_UUID:
        found = framework.GetUUIDString() if framework else '找不到'
        result.SetError('Electron Framework 版本不符（{}），位址要重推，不讀取以免誤判'.format(found))
        return

    def read(addr, size):
        error = lldb.SBError()
        data = process.ReadMemory(addr, size, error)
        if not error.Success():
            raise RuntimeError('讀取 {} 失敗：{}'.format(hex(addr), error.GetCString()))
        return data

    anchor = framework.FindSymbol(ANCHOR).GetStartAddress().GetLoadAddress(target)
    cond = anchor - ANCHOR_OFFSET + COND_OFFSET
    workers = []
    for thread in process:
        if thread.GetName() != 'libuv-worker':
            continue
        frame = thread.GetFrameAtIndex(0)
        # 只有停在 cvwait 的 x0 / x1 才是 condvar 與世代
        in_wait = '__psynch_cvwait' in (frame.GetFunctionName() or '')
        registers = [frame.FindRegister(name).GetValueAsUnsigned() for name in ('x0', 'x1')]
        workers.append((registers[0] if in_wait else 0, registers[1]))
    try:
        result.AppendMessage('cond     {}'.format(hex(cond)))
        result.AppendMessage(report(inspect(read, cond, workers)))
    except RuntimeError as err:
        result.SetError(str(err))


def __lldb_init_module(debugger, internal_dict):
    debugger.HandleCommand('command script add -f {}.threadpool_command threadpool'.format(__name__))
