import Foundation

/// Latest authenticated view of the paired computer. Only the protocol layer
/// keeps command payloads and constructs replies for the displayed revision.
struct CommunityTasks: Decodable {
  struct Step: Decodable, Identifiable {
    let id: String
    let brief: String
    let status: String
    let engine: String
  }
  struct Gate: Decodable, Identifiable {
    let id: String
    let action: String
    let brief: String
    let reason: String?
    let scope: [String]
    let outside: [String]
    let tool: Bool
    let actionable: Bool
  }
  struct Work: Decodable, Identifiable {
    let id: String
    let title: String
    let cwd: String
    let status: String
    let owner: String?
    let error: String?
    let progress: [Step]
    let gates: [Gate]
    let report: String?
    let reportTruncated: Bool
    let planned: [String]?
    let questions: [String]
    let changes: [String]
    let canStart: Bool
    let canCancel: Bool
    let canFollowUp: Bool
    let followTarget: String?
  }
  struct Directory: Decodable {
    let offset: Int
    let ids: [String]
    let total: Int
  }
  struct Pending: Decodable, Equatable {
    let id: String
    let text: String
    let cwd: String
  }
  struct FollowReceipt: Decodable, Equatable {
    let id: String
    let workId: String
    let text: String
  }
  let view: String
  let state: String
  let mode: String?
  let notice: String
  let editable: Bool
  let connected: Bool
  let canCreate: Bool
  let pending: Bool
  let created: String?
  let followed: FollowReceipt?
  let pendingCreate: Pending?
  let engines: [String]
  let omitted: Int
  let directory: Directory?
  let works: [Work]

  var attention: Int { works.filter { $0.status == "waiting_you" }.count }
  var visibleDirectory: [String] {
    guard let directory else { return [] }
    let showing = Set(works.map(\.id))
    return directory.ids.filter { !showing.contains($0) }
  }

  func intent(_ action: String, work: String? = nil, step: String? = nil, text: String? = nil, cwd: String? = nil) -> [String: String] {
    var value = ["action": action, "view": view]
    value["workId"] = work
    value["stepId"] = step
    value["text"] = text
    value["cwd"] = cwd
    return value
  }
}
