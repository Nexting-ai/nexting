import Foundation

/// One background operation and one latest pending snapshot. A busy stream must
/// not enqueue a full-history parse for every frame or publish superseded work.
@MainActor
final class CodexRenderPreparation<Input, Output> {
    private let prepare: (Input) -> Output
    private var revision = 0
    private var running = false
    private var pending: (input: Input, revision: Int, apply: (Output) -> Void)?

    init(prepare: @escaping (Input) -> Output) { self.prepare = prepare }

    func submit(_ input: Input, apply: @escaping (Output) -> Void) {
        revision &+= 1
        pending = (input, revision, apply)
        startNext()
    }

    func invalidate() {
        revision &+= 1
        pending = nil
        // Keep the active operation's slot until it finishes. Clearing it here
        // would allow concurrent access to the worker's incremental caches.
    }

    private func startNext() {
        guard !running, let request = pending else { return }
        pending = nil
        running = true
        let prepare = prepare
        Task { [weak self] in
            let result = await Task.detached(priority: .userInitiated) {
                prepare(request.input)
            }.value
            guard let self else { return }
            self.running = false
            if request.revision == self.revision { request.apply(result) }
            self.startNext()
        }
    }
}

/// UIKit sizing must stay on the main actor, but it must not monopolize it.
/// Finish a complete geometry snapshot before publishing it to a scroll view.
@MainActor
final class TranscriptGeometryPreparation<Input, Output> {
    private let prepare: (Input) async -> Output?
    private var revision = 0
    private var running = false
    private var pending: (input: Input, revision: Int, apply: (Output) -> Void)?

    init(prepare: @escaping (Input) async -> Output?) { self.prepare = prepare }

    func submit(_ input: Input, apply: @escaping (Output) -> Void) {
        revision &+= 1
        pending = (input, revision, apply)
        startNext()
    }

    func invalidate() { revision &+= 1; pending = nil }

    private func startNext() {
        guard !running, let request = pending else { return }
        pending = nil
        running = true
        Task { [weak self] in
            guard let self else { return }
            let result = await self.prepare(request.input)
            self.running = false
            if request.revision == self.revision, let result { request.apply(result) }
            self.startNext()
        }
    }
}
