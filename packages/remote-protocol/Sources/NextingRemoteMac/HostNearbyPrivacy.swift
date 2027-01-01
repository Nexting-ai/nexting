#if os(macOS)
import Foundation
@preconcurrency import CoreBluetooth
import CryptoKit
import NextingRemoteProtocol

@MainActor
public final class HostNearbyPrivacy: NSObject, @preconcurrency CBPeripheralManagerDelegate {
    private var manager: CBPeripheralManager?
    private var enabled = false
    private var signingKey = Curve25519.Signing.PrivateKey()
    private var responses: [UUID: (Date, Data)] = [:]
    private let changed: () -> Void
    public var feature: String? {
        enabled && manager?.isAdvertising == true ? RemoteNearbyPrivacy.feature(signingKey.publicKey.rawRepresentation) : nil
    }
    public init(changed: @escaping () -> Void) { self.changed = changed; super.init() }
    public func setEnabled(_ value: Bool) {
        guard value != enabled else { return }
        enabled = value
        if value {
            signingKey = Curve25519.Signing.PrivateKey()
            if manager == nil { manager = CBPeripheralManager(delegate: self, queue: .main) }
            else { configure() }
        } else {
            manager?.stopAdvertising(); manager?.removeAllServices(); responses.removeAll()
        }
    }
    public func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) { configure(); changed() }
    private func configure() {
        guard enabled, let manager, manager.state == .poweredOn else { return }
        manager.stopAdvertising(); manager.removeAllServices()
        let service = CBMutableService(type: CBUUID(string: RemoteNearbyPrivacy.service), primary: true)
        service.characteristics = [
            CBMutableCharacteristic(type: CBUUID(string: RemoteNearbyPrivacy.key), properties: [.read], value: nil, permissions: [.readable]),
            CBMutableCharacteristic(type: CBUUID(string: RemoteNearbyPrivacy.challenge), properties: [.write], value: nil, permissions: [.writeable]),
            CBMutableCharacteristic(type: CBUUID(string: RemoteNearbyPrivacy.response), properties: [.read], value: nil, permissions: [.readable])
        ]
        manager.add(service)
    }
    public func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
        guard enabled, error == nil else { return }
        peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [CBUUID(string: RemoteNearbyPrivacy.service)]])
    }
    public func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager, error: Error?) { changed() }
    public func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
        guard let request = requests.first else { return }
        guard enabled, requests.count == 1, request.offset == 0,
              request.characteristic.uuid == CBUUID(string: RemoteNearbyPrivacy.challenge),
              let nonce = request.value, nonce.count == 32 else {
            peripheral.respond(to: request, withResult: .invalidAttributeValueLength); return
        }
        responses = responses.filter { Date().timeIntervalSince($0.value.0) < 10 }
        guard responses.count < 16 || responses[request.central.identifier] != nil,
              let signature = try? signingKey.signature(for: RemoteNearbyPrivacy.message(nonce)) else {
            peripheral.respond(to: request, withResult: .insufficientResources); return
        }
        responses[request.central.identifier] = (Date(), signature)
        peripheral.respond(to: request, withResult: .success)
    }
    public func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveRead request: CBATTRequest) {
        guard enabled else { peripheral.respond(to: request, withResult: .unlikelyError); return }
        let value: Data?
        if request.characteristic.uuid == CBUUID(string: RemoteNearbyPrivacy.key) {
            value = signingKey.publicKey.rawRepresentation
        } else if request.characteristic.uuid == CBUUID(string: RemoteNearbyPrivacy.response),
                  let result = responses[request.central.identifier], Date().timeIntervalSince(result.0) < 10 {
            value = result.1
        } else { value = nil }
        guard let value else { peripheral.respond(to: request, withResult: .readNotPermitted); return }
        guard request.offset <= value.count else { peripheral.respond(to: request, withResult: .invalidOffset); return }
        request.value = value.subdata(in: request.offset..<value.count)
        peripheral.respond(to: request, withResult: .success)
    }
}
#endif
