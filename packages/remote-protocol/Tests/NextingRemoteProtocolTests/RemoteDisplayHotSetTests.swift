import Testing

@testable import NextingRemoteProtocol

@Test
func visitingADisplayMovesItToTheHotEnd() {
    var set = RemoteDisplayHotSet()
    set.visit("1")
    set.visit("2")
    set.visit("3")
    set.visit("1")
    #expect(set.visited == ["2", "3", "1"])
    #expect(set.current == "1")
}

@Test
func unknownBitrateKeepsEveryVisitedDisplayHot() {
    var set = RemoteDisplayHotSet()
    set.visit("1")
    set.visit("2")
    set.visit("3")
    #expect(RemoteDisplayHotSet.maxHotCount(availableBps: 0) == .max)
    #expect(set.evictIfCongested(availableBps: 0) == [])
    #expect(set.visited == ["1", "2", "3"])
}

@Test
func congestionEvictsTheColdestDisplayAndKeepsTheCurrentOne() {
    var set = RemoteDisplayHotSet()
    set.visit("1")
    set.visit("2")
    set.visit("3")
    let evicted = set.evictIfCongested(availableBps: 2_000_000)
    #expect(evicted == ["1", "2"])
    #expect(set.visited == ["3"])
    #expect(set.current == "3")
}

@Test
func sixMegabitPathKeepsThreeHotDisplays() {
    var set = RemoteDisplayHotSet()
    set.visit("1")
    set.visit("2")
    set.visit("3")
    #expect(RemoteDisplayHotSet.maxHotCount(availableBps: 6_000_000) == 3)
    #expect(set.evictIfCongested(availableBps: 6_000_000) == [])
    #expect(set.visited.count == 3)
}
