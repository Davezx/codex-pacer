import Foundation

actor OpenChamberMonitor: LocalHarnessMonitor {
    static let definition = LocalHarnessDefinition(
        descriptor: .init(id: .openchamber, name: "OpenChamber", symbol: "rectangle.stack",
                          website: URL(string: "https://openchamber.dev"), hasRateDisplay: true, hasTaskProgress: true),
        platforms: [.windows], home: ".pacer-openchamber", detectsDataDirectory: true, dataFile: "local.json",
        windowsExecutables: ["Programs/@openchamberelectron/OpenChamber.exe"],
        conversationScheme: "openchamber", makeMonitor: { OpenChamberMonitor(io: $0) })

    struct Row: Decodable {
        let id, state: String
        let started, updated: Double
        let title, model, request: String?
        let percent, used, capacity, output: Int?
        let first, end: Double?
    }

    private let io: LocalHarnessIO
    private var watcher: ActivityLogWatcher?
    private var home: URL?
    private var publish: (@Sendable (HarnessActivity) async -> Void)?
    private var baseline = Date.distantFuture
    private var last: HarnessActivity?
    private var interval: TimeInterval = 1
    init(io: LocalHarnessIO) { self.io = io }

    func start(home: URL, policy: ActivityRefreshPolicy, publish: @escaping @Sendable (HarnessActivity) async -> Void) async {
        await stop()
        self.home = home
        self.publish = publish
        baseline = io.now()
        interval = policy.interval
        watcher = ActivityLogWatcher(files: io.files, events: io.events, interval: interval,
                                     maximumDirectoryWatches: 1, fileExtensions: nil) { [weak self] _ in
            Task { await self?.refresh() }
        }
        await refresh()
    }

    func updatePolicy(_ policy: ActivityRefreshPolicy) async {
        interval = policy.interval
        await refresh()
    }

    func stop() async {
        watcher?.stop()
        watcher = nil
        publish = nil
        last = nil
        home = nil
    }

    func refresh() async {
        guard let home, let publish else { return }
        let now = io.now()
        var result = HarnessActivity(status: .missing)
        let paths = ["local", "remote"].map { home.appendingPathComponent($0 + ".json") }
        watcher?.update(paths, interval: interval)
        watcher?.poll(after: 10)
        for (index, path) in paths.enumerated() {
            guard let data = try? io.files.readRegularFile(path, maximumBytes: 524288),
                  let rows = try? JSONDecoder().decode([Row].self, from: data) else { continue }
            result.status = .ready
            let host = index == 0 ? "local" : "my-server"
            var seen = Set<String>()
            for row in rows.prefix(128) where seen.insert(row.id).inserted {
                Self.append(row, host: host, now: now, baseline: baseline, to: &result)
            }
        }
        guard result != last else { return }
        last = result
        await publish(result)
    }

    static func append(_ row: Row, host: String, now: Date, baseline: Date, to result: inout HarnessActivity) {
        let start = Date(timeIntervalSince1970: row.started / 1000)
        let at = Date(timeIntervalSince1970: row.updated / 1000)
        guard row.id.hasPrefix("ses_"), AgentProvider.openchamber.validatedSessionID(row.id) != nil,
              start <= at, at <= now.addingTimeInterval(30) else { return }
        let session = CompletionDismissalStore.digest([host, row.id])
        let turn = CompletionDismissalStore.digest([session, String(row.started)])
        let state: SessionActivity.ObservedTurnState
        let terminal = ["done", "failed", "interrupted"].contains(row.state)
        guard now.timeIntervalSince(at) < (terminal ? 900 : 90) else { return }
        switch row.state {
        case "done": state = .finished
        case "failed", "interrupted": state = .interrupted(failed: row.state == "failed")
        case "approval", "input":
            let kind: PendingAttentionRequest.Kind = row.state == "approval" ? .approval : .input
            state = .waiting(kind)
            result.requests.append(.init(id: CompletionDismissalStore.digest([turn, row.request ?? row.state]),
                threadID: session, sourceHostID: nil, sourceName: host, kind: kind, detectedAt: at, provider: .openchamber))
        default:
            guard let stage = ActivityStage(rawValue: row.state) else { return }
            state = .working(stage)
        }
        var task = SessionActivity.observedSession(provider: .openchamber, session: session, stage: .starting, at: at)
        task.applyObservedTitle("[\(host)] " + String((row.title ?? "OpenChamber").prefix(180)), project: host)
        task.applyObservedTurn(state, id: turn, started: start, at: at, live: at >= baseline, model: row.model)
        if let percent = row.percent { task.reportProgress(percent, at: at, turnID: turn) }
        if let used = row.used, let capacity = row.capacity {
            task.context.measure(TaskContextLevel(used: used, capacity: capacity, at: at))
        }
        if let first = row.first, let end = row.end, let output = row.output,
           first >= row.started, end <= row.updated, end > first, (1...10000000).contains(output),
           let sample = ResponsePerformance(responseID: String(first), turnID: turn, outputTokens: output,
               startedAt: Date(timeIntervalSince1970: first / 1000), completedAt: Date(timeIntervalSince1970: end / 1000),
               source: .requestUsage),
           let update = SessionPerformanceUpdate(id: task.id, turnID: turn, response: sample,
                                                  firstTokenLatency: nil, firstTokenReportedAt: nil) {
            update.apply(to: &task)
        }
        result.activities.append(task)
        result.conversationURLs[task.id] = URL(string: "openchamber://session/" + row.id)
    }
}
