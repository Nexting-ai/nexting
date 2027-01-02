import Foundation

/// Match questions within a page by position. Across pages only the absolute
/// record and row survive. The caller supplies decoded blocks in display order.
enum CCBlockPresentation {
    struct BlockCarry: Equatable {
        var turnStart: Date?
        var hideFollowing = false
        var openAsk: OpenAsk?

        struct OpenAsk: Equatable {
            /// Absolute index of the ask's record (back-patch key across calls).
            var abs: Int
            /// Position of the ask's record in the call that converted it;
            /// nil once carried into a later call.
            var offset: Int?
            var row: Int
            var questions: [String]
        }
    }

    struct BlockBackPatch: Equatable {
        var askAbs: Int
        var row: Int
        var answers: [String: String]
    }

    static func mark(_ block: inout CCBlock, hidden: Bool, hideFollowing: inout Bool, turnStart: Date?) {
        if block.kind == .user {
            hideFollowing = hidden
            block.hiddenOnOfficialWindow = hidden
            if !block.isSyntheticUserInjection {
                block.sentAt = turnStart
                block.handoffConfirmed = true
            }
        } else if hideFollowing {
            block.hiddenOnOfficialWindow = true
        }
    }

    static func applyAnswer(
        _ block: inout CCBlock, openAsk: inout BlockCarry.OpenAsk?, starts: [Int],
        rows: inout [CCBlock], backPatches: inout [BlockBackPatch]
    ) {
        guard block.kind == .toolResult, !block.isError, let ask = openAsk,
              let answers = CCAskAnswers.parseAskAnswers(block.text, questions: ask.questions)
        else { return }
        if let offset = ask.offset, starts.indices.contains(offset),
           case let index = starts[offset] + ask.row, rows.indices.contains(index),
           rows[index].kind == .toolUse {
            rows[index].askAnswers = answers
        } else {
            backPatches.append(BlockBackPatch(askAbs: ask.abs, row: ask.row, answers: answers))
        }
        block.text = CCAskAnswers.askAnsweredSummary(questions: ask.questions, answers: answers)
        openAsk = nil
    }

    static func trackQuestion(
        _ block: CCBlock, index: Int, offset: Int, row: Int, openAsk: inout BlockCarry.OpenAsk?
    ) {
        guard block.kind == .toolUse, block.toolName == "AskUserQuestion" else { return }
        let questions = CCAskAnswers.askQuestionTexts(block.text)
        openAsk = questions.isEmpty ? nil
            : BlockCarry.OpenAsk(abs: index, offset: offset, row: row, questions: questions)
    }
}
