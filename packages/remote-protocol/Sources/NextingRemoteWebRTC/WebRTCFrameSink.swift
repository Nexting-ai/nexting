import CoreVideo
import Foundation
@preconcurrency import LiveKitWebRTC
import NextingRemoteProtocol

/// Pixel-carried display identity written only on the encoder's final I420 input.
/// Three spatial copies each carry magic + token + CRC. Detection requires two
/// matching valid copies, tolerates bounded codec quantization, and never reads
/// chroma planes.
public enum RemoteVideoFrameMarker {
    private static let magic: UInt16 = 0xD35A
    private static let bitCount = 64
    private static let bitsPerRow = 8
    public static let minimumWidth = 128
    public static let minimumHeight = 64

    // Preserve the original layout wherever it fits. Severe adaptation can
    // produce smaller frames; both ends select the compact layout from the
    // final encoded dimensions, without another detection pass or wire field.
    private static func cellSize(width: Int, height: Int) -> Int? {
        guard width >= minimumWidth, height >= minimumHeight else { return nil }
        return width >= 256 && height >= 128 ? 8 : 4
    }

    public static func makeMarkedCopy(
        of frame: LKRTCVideoFrame,
        token: UInt32,
        encoderWidth: Int? = nil,
        encoderHeight: Int? = nil
    ) -> LKRTCVideoFrame? {
        let adapted: LKRTCCVPixelBuffer?
        if encoderWidth != nil || encoderHeight != nil {
            guard let width = encoderWidth, let height = encoderHeight,
                  cellSize(width: width, height: height) != nil,
                  width <= Int(Int32.max), height <= Int(Int32.max),
                  let cvBuffer = frame.buffer as? LKRTCCVPixelBuffer else { return nil }
            // Native H264 may receive an unscaled CV frame and let VT resize it
            // into its configured session. Its I420 path instead copies source
            // dimensions into that session's pixel pool. Match the actual
            // encoder size before replacing CV input with a marked I420 copy.
            adapted = LKRTCCVPixelBuffer(
                pixelBuffer: cvBuffer.pixelBuffer,
                adaptedWidth: Int32(width),
                adaptedHeight: Int32(height),
                cropWidth: cvBuffer.cropWidth,
                cropHeight: cvBuffer.cropHeight,
                cropX: cvBuffer.cropX,
                cropY: cvBuffer.cropY
            )
        } else {
            adapted = frame.buffer as? LKRTCCVPixelBuffer
        }
        if let adapted,
            CVPixelBufferGetPixelFormatType(adapted.pixelBuffer) == kCVPixelFormatType_32BGRA,
            let bgraMarked = makeMarkedBGRACopy(of: frame, adapted: adapted, token: token)
        {
            return bgraMarked
        }
        let source = adapted?.toI420() ?? frame.buffer.toI420()
        if let width = encoderWidth, let height = encoderHeight {
            guard Int(source.width) == width, Int(source.height) == height else { return nil }
        }
        guard validate(source) else { return nil }
        let copy = LKRTCMutableI420Buffer(
            width: source.width,
            height: source.height,
            strideY: max(source.width, source.strideY),
            strideU: max(source.chromaWidth, source.strideU),
            strideV: max(source.chromaWidth, source.strideV)
        )
        guard copyPlanes(from: source, to: copy), write(token: token, to: copy)
        else {
            return nil
        }
        let marked = LKRTCVideoFrame(
            buffer: copy,
            rotation: frame.rotation,
            timeStampNs: frame.timeStampNs
        )
        marked.timeStamp = frame.timeStamp
        return marked
    }

    private static func makeMarkedBGRACopy(
        of frame: LKRTCVideoFrame, adapted: LKRTCCVPixelBuffer, token: UInt32
    ) -> LKRTCVideoFrame? {
        let width = Int(adapted.width), height = Int(adapted.height)
        guard let cellSize = cellSize(width: width, height: height),
            adapted.bufferSizeForCroppingAndScaling(toWidth: adapted.width, height: adapted.height) == 0
        else { return nil }
        var result: CVPixelBuffer?
        guard CVPixelBufferCreate(
            kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
            [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &result
        ) == kCVReturnSuccess, let copy = result,
            // BGRA scaling uses the SDK's native path and needs no scratch
            // buffer. Preserve the format to avoid two VT session resets for
            // each marker (BGRA -> I420/NV12 -> BGRA).
            adapted.cropAndScale(to: copy, withTempBuffer: nil),
            CVPixelBufferLockBaseAddress(copy, []) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(copy, []) }
        let stride = CVPixelBufferGetBytesPerRow(copy)
        guard stride >= width * 4,
            let bytes = CVPixelBufferGetBaseAddress(copy)?.assumingMemoryBound(to: UInt8.self),
            let origins = markerOrigins(width: width, height: height, strideY: stride, cellSize: cellSize)
        else { return nil }
        let value = payload(token: token)
        for origin in origins {
            writeCopy(value, dataY: bytes, strideY: stride,
                      originX: origin.x, originY: origin.y, cellSize: cellSize, bytesPerPixel: 4)
        }
        CVBufferPropagateAttachments(adapted.pixelBuffer, copy)
        let marked = LKRTCVideoFrame(buffer: LKRTCCVPixelBuffer(pixelBuffer: copy),
                                    rotation: frame.rotation, timeStampNs: frame.timeStampNs)
        marked.timeStamp = frame.timeStamp
        return marked
    }

    @discardableResult
    static func write(
        token: UInt32,
        to buffer: LKRTCMutableI420Buffer
    ) -> Bool {
        let width = Int(buffer.width)
        let height = Int(buffer.height)
        let strideY = Int(buffer.strideY)
        guard let cellSize = cellSize(width: width, height: height),
            let origins = markerOrigins(
            width: width,
            height: height,
            strideY: strideY,
            cellSize: cellSize
        ) else {
            return false
        }
        let value = payload(token: token)
        for origin in origins {
            writeCopy(
                value,
                dataY: buffer.mutableDataY,
                strideY: strideY,
                originX: origin.x,
                originY: origin.y,
                cellSize: cellSize
            )
        }
        return true
    }

    public static func detect(
        in buffer: any LKRTCI420BufferProtocol
    ) -> UInt32? {
        detect(
            dataY: buffer.dataY,
            width: Int(buffer.width),
            height: Int(buffer.height),
            strideY: Int(buffer.strideY)
        )
    }

    public static func detect(in buffer: LKRTCCVPixelBuffer) -> UInt32? {
        let pixelBuffer = buffer.pixelBuffer
        let format = CVPixelBufferGetPixelFormatType(pixelBuffer)
        let isNV12 =
            format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
            || format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        if isNV12,
            CVPixelBufferGetPlaneCount(pixelBuffer) == 2,
            buffer.cropWidth == buffer.width,
            buffer.cropHeight == buffer.height,
            buffer.cropX >= 0,
            buffer.cropY >= 0,
            CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly) == kCVReturnSuccess
        {
            defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
            let planeWidth = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
            let planeHeight = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
            let cropX = Int(buffer.cropX)
            let cropY = Int(buffer.cropY)
            let cropWidth = Int(buffer.cropWidth)
            let cropHeight = Int(buffer.cropHeight)
            let strideY = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
            if cropX + cropWidth <= planeWidth,
                cropY + cropHeight <= planeHeight,
                let baseY = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)?
                    .assumingMemoryBound(to: UInt8.self)
            {
                let croppedY = baseY + cropY * strideY + cropX
                return detect(
                    dataY: croppedY,
                    width: cropWidth,
                    height: cropHeight,
                    strideY: strideY
                )
            }
        }
        return detect(in: buffer.toI420())
    }

    public static func detect(in pixelBuffer: CVPixelBuffer) -> UInt32? {
        let format = CVPixelBufferGetPixelFormatType(pixelBuffer)
        guard
            format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
                || format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            CVPixelBufferGetPlaneCount(pixelBuffer) == 2,
            CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
                == kCVReturnSuccess
        else {
            return nil
        }
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let dataY = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0)?
            .assumingMemoryBound(to: UInt8.self)
        else {
            return nil
        }
        return detect(
            dataY: dataY,
            width: CVPixelBufferGetWidthOfPlane(pixelBuffer, 0),
            height: CVPixelBufferGetHeightOfPlane(pixelBuffer, 0),
            strideY: CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        )
    }

    static func detect(
        dataY: UnsafePointer<UInt8>,
        width: Int,
        height: Int,
        strideY: Int
    ) -> UInt32? {
        guard let cellSize = cellSize(width: width, height: height),
            let origins = markerOrigins(
            width: width,
            height: height,
            strideY: strideY,
            cellSize: cellSize
        ) else {
            return nil
        }
        let validTokens = origins.compactMap {
            decodeCopy(
                dataY: dataY,
                strideY: strideY,
                originX: $0.x,
                originY: $0.y,
                cellSize: cellSize
            )
        }
        let counts = Dictionary(grouping: validTokens, by: { $0 })
            .mapValues(\.count)
        guard
            let winner = counts.max(by: { $0.value < $1.value }),
            winner.value >= 2
        else {
            return nil
        }
        return winner.key
    }

    private static func validate(
        _ buffer: any LKRTCI420BufferProtocol
    ) -> Bool {
        let width = Int(buffer.width)
        let height = Int(buffer.height)
        let chromaWidth = Int(buffer.chromaWidth)
        let chromaHeight = Int(buffer.chromaHeight)
        let expectedChromaWidth = (width + 1) / 2
        let expectedChromaHeight = (height + 1) / 2
        return cellSize(width: width, height: height) != nil
            && Int(buffer.strideY) >= width
            && chromaWidth == expectedChromaWidth
            && chromaHeight == expectedChromaHeight
            && Int(buffer.strideU) >= chromaWidth
            && Int(buffer.strideV) >= chromaWidth
    }

    private static func markerOrigins(
        width: Int,
        height: Int,
        strideY: Int,
        cellSize: Int
    ) -> [(x: Int, y: Int)]? {
        let copyWidth = bitsPerRow * cellSize * 2
        let copyHeight = (bitCount / bitsPerRow) * cellSize
        guard
            width >= copyWidth * 2,
            height >= copyHeight * 2,
            strideY >= width
        else {
            return nil
        }
        return [
            (0, 0),
            (width - copyWidth, 0),
            (0, height - copyHeight),
        ]
    }

    private static func payload(token: UInt32) -> UInt64 {
        UInt64(magic) << 48
            | UInt64(token) << 16
            | UInt64(crc16(token: token))
    }

    private static func decodeCopy(
        dataY: UnsafePointer<UInt8>,
        strideY: Int,
        originX: Int,
        originY: Int,
        cellSize: Int
    ) -> UInt32? {
        var value: UInt64 = 0
        for bitIndex in 0..<bitCount {
            let row = bitIndex / bitsPerRow
            let column = bitIndex % bitsPerRow
            let x = originX + column * cellSize * 2
            let y = originY + row * cellSize
            let left = average(
                dataY: dataY,
                strideY: strideY,
                x: x,
                y: y,
                cellSize: cellSize
            )
            let right = average(
                dataY: dataY,
                strideY: strideY,
                x: x + cellSize,
                y: y,
                cellSize: cellSize
            )
            guard abs(left - right) >= 48 else { return nil }
            value = (value << 1) | UInt64(left > right ? 1 : 0)
        }
        guard UInt16(value >> 48) == magic else { return nil }
        let token = UInt32(truncatingIfNeeded: value >> 16)
        guard UInt16(truncatingIfNeeded: value) == crc16(token: token) else {
            return nil
        }
        return token
    }

    private static func writeCopy(
        _ payload: UInt64,
        dataY: UnsafeMutablePointer<UInt8>,
        strideY: Int,
        originX: Int,
        originY: Int,
        cellSize: Int,
        bytesPerPixel: Int = 1
    ) {
        for bitIndex in 0..<bitCount {
            let shift = bitCount - 1 - bitIndex
            let bit = (payload >> shift) & 1
            let row = bitIndex / bitsPerRow
            let column = bitIndex % bitsPerRow
            let x = originX + column * cellSize * 2
            let y = originY + row * cellSize
            fill(
                dataY: dataY,
                strideY: strideY,
                x: x,
                y: y,
                value: bit == 1 ? 208 : 48,
                cellSize: cellSize,
                bytesPerPixel: bytesPerPixel
            )
            fill(
                dataY: dataY,
                strideY: strideY,
                x: x + cellSize,
                y: y,
                value: bit == 1 ? 48 : 208,
                cellSize: cellSize,
                bytesPerPixel: bytesPerPixel
            )
        }
    }

    private static func fill(
        dataY: UnsafeMutablePointer<UInt8>,
        strideY: Int,
        x: Int,
        y: Int,
        value: UInt8,
        cellSize: Int,
        bytesPerPixel: Int
    ) {
        for row in y..<(y + cellSize) {
            let destination = dataY + row * strideY + x * bytesPerPixel
            if bytesPerPixel == 1 {
                memset(destination, Int32(value), cellSize)
            } else {
                for column in 0..<cellSize {
                    destination[column * 4] = value
                    destination[column * 4 + 1] = value
                    destination[column * 4 + 2] = value
                    destination[column * 4 + 3] = 255
                }
            }
        }
    }

    private static func average(
        dataY: UnsafePointer<UInt8>,
        strideY: Int,
        x: Int,
        y: Int,
        cellSize: Int
    ) -> Int {
        var total = 0
        for row in (y + 1)..<(y + cellSize - 1) {
            for column in (x + 1)..<(x + cellSize - 1) {
                total += Int(dataY[row * strideY + column])
            }
        }
        return total / ((cellSize - 2) * (cellSize - 2))
    }

    private static func crc16(token: UInt32) -> UInt16 {
        let bytes: [UInt8] = [
            UInt8(truncatingIfNeeded: magic >> 8),
            UInt8(truncatingIfNeeded: magic),
            UInt8(truncatingIfNeeded: token >> 24),
            UInt8(truncatingIfNeeded: token >> 16),
            UInt8(truncatingIfNeeded: token >> 8),
            UInt8(truncatingIfNeeded: token),
        ]
        var crc: UInt16 = 0xFFFF
        for byte in bytes {
            crc ^= UInt16(byte) << 8
            for _ in 0..<8 {
                crc = (crc & 0x8000) != 0
                    ? (crc << 1) ^ 0x1021
                    : crc << 1
            }
        }
        return crc
    }

    private static func copyPlanes(
        from source: any LKRTCI420BufferProtocol,
        to destination: LKRTCMutableI420Buffer
    ) -> Bool {
        let width = Int(source.width)
        let height = Int(source.height)
        let chromaWidth = Int(source.chromaWidth)
        let chromaHeight = Int(source.chromaHeight)
        let sourceStrideY = Int(source.strideY)
        let sourceStrideU = Int(source.strideU)
        let sourceStrideV = Int(source.strideV)
        let destinationStrideY = Int(destination.strideY)
        let destinationStrideU = Int(destination.strideU)
        let destinationStrideV = Int(destination.strideV)
        guard
            width > 0,
            height > 0,
            chromaWidth == (width + 1) / 2,
            chromaHeight == (height + 1) / 2,
            Int(destination.chromaWidth) == chromaWidth,
            Int(destination.chromaHeight) == chromaHeight,
            sourceStrideY >= width,
            sourceStrideU >= chromaWidth,
            sourceStrideV >= chromaWidth,
            destinationStrideY >= width,
            destinationStrideU >= chromaWidth,
            destinationStrideV >= chromaWidth
        else {
            return false
        }
        for row in 0..<height {
            memcpy(
                destination.mutableDataY + row * destinationStrideY,
                source.dataY + row * sourceStrideY,
                width
            )
        }
        for row in 0..<chromaHeight {
            memcpy(
                destination.mutableDataU + row * destinationStrideU,
                source.dataU + row * sourceStrideU,
                chromaWidth
            )
            memcpy(
                destination.mutableDataV + row * destinationStrideV,
                source.dataV + row * sourceStrideV,
                chromaWidth
            )
        }
        return true
    }
}

public struct WebRTCDecodedVideoFrame: @unchecked Sendable {
    public let pixelBuffer: CVPixelBuffer
    public let metadata: RemoteDecodedFrame
    public let markerToken: UInt32?

    public init(
        pixelBuffer: CVPixelBuffer,
        metadata: RemoteDecodedFrame,
        markerToken: UInt32? = nil
    ) {
        self.pixelBuffer = pixelBuffer
        self.metadata = metadata
        self.markerToken = markerToken
    }
}

private enum DecodedFrameStorage: @unchecked Sendable {
    case native(CVPixelBuffer)
    case i420(any LKRTCI420BufferProtocol)
}

private struct PendingDecodedFrame: @unchecked Sendable {
    let storage: DecodedFrameStorage
    let metadata: RemoteDecodedFrame
    let markerToken: UInt32?
}

private final class DecodedFrameConverter: @unchecked Sendable {
    private let handler: WebRTCFrameSink.FrameHandler
    private let pool = NV12PixelBufferPool()

    init(handler: @escaping WebRTCFrameSink.FrameHandler) {
        self.handler = handler
    }

    func consume(_ pending: PendingDecodedFrame) {
        let pixelBuffer: CVPixelBuffer?
        switch pending.storage {
        case .native(let native):
            pixelBuffer = native
        case .i420(let planar):
            pixelBuffer = pool.makePixelBuffer(from: planar)
        }
        guard let pixelBuffer else { return }
        handler(
            .init(
                pixelBuffer: pixelBuffer,
                metadata: pending.metadata,
                markerToken: pending.markerToken
            )
        )
    }
}

private final class NV12PixelBufferPool: @unchecked Sendable {
    private static let allocationLimit = 4

    private var pool: CVPixelBufferPool?
    private var width = 0
    private var height = 0

    func makePixelBuffer(
        from source: any LKRTCI420BufferProtocol
    ) -> CVPixelBuffer? {
        let width = Int(source.width)
        let height = Int(source.height)
        let chromaWidth = Int(source.chromaWidth)
        let chromaHeight = Int(source.chromaHeight)
        guard
            width > 0,
            height > 0,
            chromaWidth == (width + 1) / 2,
            chromaHeight == (height + 1) / 2,
            Int(source.strideY) >= width,
            Int(source.strideU) >= chromaWidth,
            Int(source.strideV) >= chromaWidth,
            width <= Int(Int32.max),
            height <= Int(Int32.max)
        else {
            return nil
        }
        guard let pool = pool(width: width, height: height) else {
            return nil
        }
        let auxiliary: [CFString: Any] = [
            kCVPixelBufferPoolAllocationThresholdKey:
                Self.allocationLimit
        ]
        var output: CVPixelBuffer?
        let createStatus = CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(
            kCFAllocatorDefault,
            pool,
            auxiliary as CFDictionary,
            &output
        )
        guard createStatus == kCVReturnSuccess, let output else { return nil }
        guard
            CVPixelBufferGetPlaneCount(output) == 2,
            CVPixelBufferGetWidthOfPlane(output, 0) >= width,
            CVPixelBufferGetHeightOfPlane(output, 0) >= height,
            CVPixelBufferGetWidthOfPlane(output, 1) >= chromaWidth,
            CVPixelBufferGetHeightOfPlane(output, 1) >= chromaHeight,
            CVPixelBufferLockBaseAddress(output, []) == kCVReturnSuccess
        else {
            return nil
        }
        defer { CVPixelBufferUnlockBaseAddress(output, []) }
        guard
            let destinationY = CVPixelBufferGetBaseAddressOfPlane(output, 0)?
                .assumingMemoryBound(to: UInt8.self),
            let destinationUV = CVPixelBufferGetBaseAddressOfPlane(output, 1)?
                .assumingMemoryBound(to: UInt8.self)
        else {
            return nil
        }
        let destinationStrideY = CVPixelBufferGetBytesPerRowOfPlane(output, 0)
        let destinationStrideUV = CVPixelBufferGetBytesPerRowOfPlane(output, 1)
        guard
            destinationStrideY >= width,
            destinationStrideUV >= chromaWidth * 2,
            destinationStrideY <= Int(Int32.max),
            destinationStrideUV <= Int(Int32.max)
        else {
            return nil
        }
        let result = LKRTCYUVHelper.i420(
            toNV12: source.dataY,
            srcStrideY: source.strideY,
            srcU: source.dataU,
            srcStrideU: source.strideU,
            srcV: source.dataV,
            srcStrideV: source.strideV,
            dstY: destinationY,
            dstStrideY: Int32(destinationStrideY),
            dstUV: destinationUV,
            dstStrideUV: Int32(destinationStrideUV),
            width: source.width,
            height: source.height
        )
        return result == 0 ? output : nil
    }

    private func pool(width: Int, height: Int) -> CVPixelBufferPool? {
        if self.width == width, self.height == height, let pool {
            return pool
        }
        pool = nil
        self.width = 0
        self.height = 0
        let poolAttributes: [CFString: Any] = [
            kCVPixelBufferPoolMinimumBufferCountKey: Self.allocationLimit
        ]
        let pixelAttributes: [CFString: Any] = [
            kCVPixelBufferPixelFormatTypeKey:
                kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            kCVPixelBufferWidthKey: width,
            kCVPixelBufferHeightKey: height,
            kCVPixelBufferMetalCompatibilityKey: true,
            kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
        ]
        var created: CVPixelBufferPool?
        guard
            CVPixelBufferPoolCreate(
                kCFAllocatorDefault,
                poolAttributes as CFDictionary,
                pixelAttributes as CFDictionary,
                &created
            ) == kCVReturnSuccess,
            let created
        else {
            return nil
        }
        self.width = width
        self.height = height
        pool = created
        return created
    }
}

public final class WebRTCFrameSink:
    NSObject, LKRTCVideoRenderer, @unchecked Sendable
{
    public typealias FrameHandler =
        @Sendable (
            WebRTCDecodedVideoFrame
        ) -> Void

    private let framePump: LatestFramePump<PendingDecodedFrame>
    private let lock = NSLock()
    private var nextFrameId: UInt64 = 1
    private var loggedBufferType = false

    private let trace: RemotePathTrace?

    public init(trace: RemotePathTrace? = nil, handler: @escaping FrameHandler) {
        self.trace = trace
        let converter = DecodedFrameConverter(handler: handler)
        framePump = LatestFramePump(
            label: "com.nexting.remote.webrtc.decoded-frames",
            consumer: converter.consume
        )
    }

    public func setSize(_ size: CGSize) {
        if claimLogSlot() {
            WebRTCDiag.log("sink setSize \(size.width)x\(size.height)")
        }
    }

    public func renderFrame(_ frame: LKRTCVideoFrame?) {
        guard let frame else { return }
        let callbackNs = DispatchTime.now().uptimeNanoseconds
        trace?.record("sinkCallback", at: Double(callbackNs) / 1e9, values: ["rtp": Double(UInt32(bitPattern: frame.timeStamp)), "pumpDropped": Double(framePump.droppedCount)])
        if claimLogSlot() {
            WebRTCDiag.log(
                "sink buffer type: \(type(of: frame.buffer)) w=\(frame.width) h=\(frame.height)"
            )
        }
        let markerToken: UInt32?
        let storage: DecodedFrameStorage
        if let cvBuffer = frame.buffer as? LKRTCCVPixelBuffer {
            markerToken = RemoteVideoFrameMarker.detect(in: cvBuffer)
            storage = .native(cvBuffer.pixelBuffer)
        } else {
            let i420 = frame.buffer.toI420()
            markerToken = RemoteVideoFrameMarker.detect(in: i420)
            storage = .i420(i420)
        }
        lock.lock()
        let frameId = nextFrameId
        nextFrameId &+= 1
        lock.unlock()

        let metadata = RemoteDecodedFrame(
            frameId: frameId,
            width: Int(frame.width),
            height: Int(frame.height),
            renderTimestampNs: UInt64(max(0, frame.timeStampNs)),
            rtpTimestamp: UInt32(bitPattern: frame.timeStamp),
            decodeTimestampNs: callbackNs
        )
        framePump.submit(
            .init(
                storage: storage,
                metadata: metadata,
                markerToken: markerToken
            ),
            priority: markerToken != nil
        )
    }

    private func claimLogSlot() -> Bool {
        lock.withLock {
            guard !loggedBufferType else { return false }
            loggedBufferType = true
            return true
        }
    }
}
