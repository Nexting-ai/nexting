import Foundation

public struct RemotePathArtifactReceipt: Codable, Sendable {
    public struct ServerClock: Codable, Sendable {
        public let s2: Double
        public let s3: Double
        public let node: String
    }
    public let clock: ServerClock?
    public let ok: Bool
    public let epoch: String
    public let index: Int
    public func accepts(_ chunk: RemotePathChunk) -> Bool { ok && epoch == chunk.epoch && index == chunk.index }
}

extension RemoteDiagnosticUploader {
    // Empty nonterminal chunks are bounded clock probes emitted by the same
    // trace writer. They preserve clock coverage without sending media logs.
    private static func isClockProbe(_ chunk: RemotePathChunk) -> Bool {
        chunk.clock == nil && chunk.parentEpoch == nil && chunk.events.isEmpty && !chunk.terminal
    }
    /// Runs independently of the small, rotated numeric journal. Never discard
    /// unacknowledged chunks on HTTP failures or account changes.
    func uploadPathArtifacts() async {
        guard !pathUploading, let credentials else { return }
        pathUploading = true
        defer { pathUploading = false }
        do {
            guard FileManager.default.fileExists(atPath: pathDirectory.path) else { return }
            try RemotePathTrace.prune(pathDirectory)
            let auth = try await credentials()
            guard UUID(uuidString: auth.ownerID) != nil else { return }
            let eligible = Set(bindings.filter { $0.ownerID == auth.ownerID && $0.boundAt >= Date().timeIntervalSince1970 - 86400 }.map(\.sessionID))
            guard !eligible.isEmpty else { return }
            let files = try FileManager.default.contentsOfDirectory(at: pathDirectory, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey]).sorted { $0.lastPathComponent < $1.lastPathComponent }
            let keyFor: (URL) -> String = { auth.ownerID + "/" + $0.lastPathComponent }
            pathRetry.retain(Set(files.map(keyFor)))
            var sent = 0
            for file in files where file.pathExtension == "json" {
                guard sent < 4, !Task.isCancelled else { return }
                guard eligible.contains(String(file.lastPathComponent.prefix(36))) else { continue }
                let key = keyFor(file)
                guard pathRetry.canAttempt(key, now: uploadClock()) else { continue }
                do {
                    let resource = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey, .isSymbolicLinkKey])
                    guard resource.isRegularFile == true, resource.isSymbolicLink != true, (resource.fileSize ?? Int.max) <= 1024 * 1024 else {
                        throw RemotePathArtifactLocalFailure.invalidFile
                    }
                    if mediaActivity.isActive, (resource.fileSize ?? Int.max) > 4096 { continue }
                    let data = try Data(contentsOf: file)
                    let chunk = try JSONDecoder().decode(RemotePathChunk.self, from: data)
                    guard eligible.contains(chunk.sessionID), chunk.role == role.rawValue else {
                        throw RemotePathArtifactLocalFailure.invalidFile
                    }
                    let clockProbe = Self.isClockProbe(chunk) && data.count <= 4096
                    if mediaActivity.isActive && !clockProbe { continue }
                    sent += 1
                    let current = try await credentials()
                    guard current.ownerID == auth.ownerID, !Task.isCancelled else { return }
                    let c1 = ProcessInfo.processInfo.systemUptime
                    let receipt: RemotePathArtifactReceipt
                    if clockProbe {
                        receipt = try await sendPathArtifact(chunk, data: data, ownerID: auth.ownerID)
                    } else {
                        guard let uploaded = try await mediaActivity.uploadIfIdle({ [self] in
                            try await sendPathArtifact(chunk, data: data, ownerID: auth.ownerID)
                        }) else { continue }
                        receipt = uploaded
                    }
                    let c4 = ProcessInfo.processInfo.systemUptime
                    guard receipt.accepts(chunk) else { throw URLError(.badServerResponse) }
                    if chunk.clock == nil, chunk.parentEpoch == nil, (clockProbe || chunk.index % 10 == 0 || chunk.terminal), let clock = receipt.clock, clock.node.count == 64,
                       clock.s2.isFinite, clock.s3.isFinite, clock.s3 >= clock.s2,
                       clock.s3 - clock.s2 <= c4 - c1 {
                        try RemotePathTrace.saveClock(.init(c1: c1, c4: c4, s2: clock.s2, s3: clock.s3, node: clock.node, epoch: chunk.epoch), for: chunk, directory: pathDirectory)
                    }
                    let after = try await credentials()
                    guard after.ownerID == auth.ownerID, !Task.isCancelled else { return }
                    try FileManager.default.removeItem(at: file)
                    pathRetry.entries.removeValue(forKey: key)
                } catch {
                    guard !Task.isCancelled, !(error is CancellationError) else { return }
                    let next = pathRetry.failed(key, error: error, now: uploadClock())
                    let status = (error as? RemoteDiagnosticUploadFailure)?.statusCode ?? 0
                    WebRTCDiag.log("remote path upload deferred http=\(status) attempt=\(next.attempt) retrySeconds=\(Int(next.delay))")
                    let nsError = error as NSError
                    var fields = ["attempt": String(next.attempt), "retrySeconds": String(next.delay)]
                    if status != 0 { fields["httpStatus"] = String(status) }
                    else {
                        fields["code"] = String(nsError.code)
                        fields["domain"] = [NSURLErrorDomain, NSPOSIXErrorDomain].contains(nsError.domain) ? nsError.domain : "other"
                    }
                    _ = WebRTCIceDiagnosticJournal(url: journalURL).append(.init(kind: "artifactUpload", fields: fields),
                        peer: uploadDiagnosticPeer, generation: String(file.lastPathComponent.prefix(36)))
                }
            }
        } catch { WebRTCDiag.log("remote path artifact upload deferred") }
    }

    private func sendPathArtifact(_ chunk: RemotePathChunk, data: Data,
                                  ownerID: String) async throws -> RemotePathArtifactReceipt {
        try Task.checkCancellation()
        // Bulk admission hops through a cancellable task. Revalidate after that
        // hop so a stopped uploader or account switch cannot send old evidence.
        guard let credentials else { throw CancellationError() }
        let current = try await credentials()
        guard current.ownerID == ownerID, !Task.isCancelled else { throw CancellationError() }
        if let hostPathUpload {
            return try await hostPathUpload(chunk.sessionID, ownerID, chunk)
        } else {
            guard role == .controller, !current.token.isEmpty, !current.deviceID.isEmpty else { throw URLError(.userAuthenticationRequired) }
            var request = URLRequest(url: baseURL.appendingPathComponent("api/v1/remote/sessions/\(chunk.sessionID)/path-artifacts"))
            request.httpMethod = "POST"; request.httpBody = data; request.timeoutInterval = 8
            request.setValue("Bearer \(current.token)", forHTTPHeaderField: "Authorization")
            request.setValue(current.deviceID, forHTTPHeaderField: "X-Device-Id")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let (body, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
            guard http.statusCode == 200 else {
                throw RemoteDiagnosticUploadFailure(statusCode: http.statusCode, retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
            }
            guard body.count <= 4096 else { throw URLError(.dataLengthExceedsMaximum) }
            do { return try JSONDecoder().decode(RemotePathArtifactReceipt.self, from: body) }
            catch { throw URLError(.badServerResponse) }
        }
    }
}
