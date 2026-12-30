import Testing
@testable import NextingRemoteProtocol

@Test func submittedButUnpresentedPictureRetriesWithoutNewDecode() {
    var policy = RemotePresentationRetry()
    #expect(policy.needsSubmission(version: 1, at: 0))
    policy.submitted(version: 1, at: 0)
    #expect(!policy.needsSubmission(version: 1, at: 0.05))
    #expect(policy.needsSubmission(version: 1, at: 0.1))
    policy.submitted(version: 1, at: 0.1)
    #expect(policy.needsSubmission(version: 1, at: 0.21))
    policy.submitted(version: 1, at: 0.21)
    #expect(!policy.needsSubmission(version: 1, at: 10))
    #expect(policy.needsSubmission(version: 2, at: 10))
}

@Test func actualPresentationStopsRetriesButOldCallbacksCannotConfirmNewPicture() {
    var policy = RemotePresentationRetry()
    policy.submitted(version: 1, at: 0)
    policy.presented(version: 1)
    #expect(!policy.needsSubmission(version: 1, at: 2))
    policy.submitted(version: 2, at: 2)
    policy.presented(version: 1)
    #expect(policy.needsSubmission(version: 2, at: 2.2))
    policy.presented(version: 2)
    #expect(!policy.needsSubmission(version: 2, at: 3))
}

@Test func replacementTargetCanPresentTheSameVersionAgain() {
    var policy = RemotePresentationRetry()
    policy.submitted(version: 5, at: 0)
    policy.presented(version: 5)
    policy = RemotePresentationRetry()
    #expect(policy.needsSubmission(version: 5, at: 1))
    policy.submitted(version: 5, at: 1)
    #expect(!policy.needsSubmission(version: 5, at: .nan))
    #expect(!policy.needsSubmission(version: 5, at: 0))
    #expect(policy.needsSubmission(version: 5, at: 1.2))
}

@Test func fastDisplayReceiptBeforeSubmissionBookkeepingStillConfirmsThePicture() {
    var policy = RemotePresentationRetry()
    policy.presented(version: 1)
    policy.submitted(version: 1, at: 0)
    #expect(!policy.needsSubmission(version: 1, at: 1))
}
