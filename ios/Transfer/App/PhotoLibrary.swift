import AVFoundation
import Photos
import UniformTypeIdentifiers

/// Where a picked photo or video is taken from when the app may read the photo library (ios-client::REQ-002/AC-08)
protocol PhotoLibrary: Sendable {
    /// Asks for read access, which iOS asks the user about only the first time. True with full access and with access
    /// limited to a selection.
    func requestAccess() async -> Bool
    /// The name the item goes under, or nil when the app cannot reach it, as with limited access that leaves it out
    func name(of item: String) async -> String?
    /// Copies the item, as edited, into the outgoing folder in the format it goes in (ios-client::REQ-002/AC-02).
    /// `downloading` gets the share of the download from iCloud done, and is called only after the library stated that
    /// the item is not on the phone. A failed download throws `SendFailure.iCloudDownload`; cancelling the task stops
    /// the download and throws `CancellationError`.
    func take(_ item: String, downloading: @escaping @Sendable (Double) -> Void) async throws -> URL
}

/// The photo library through PhotoKit
struct PhotoKitLibrary: PhotoLibrary {
    func requestAccess() async -> Bool {
        switch await PHPhotoLibrary.requestAuthorization(for: .readWrite) {
        case .authorized, .limited: true
        default: false
        }
    }

    func name(of item: String) async -> String? {
        guard let asset = Self.asset(item) else { return nil }
        let resources = PHAssetResource.assetResources(for: asset)
        let original = resources.first { $0.type == .photo || $0.type == .video } ?? resources.first
        guard let original else { return nil }
        let type = UTType(original.uniformTypeIdentifier)
        return asset.mediaType == .image ? LibraryMedia.sentPhotoName(original.originalFilename, type: type) : original.originalFilename
    }

    func take(_ item: String, downloading: @escaping @Sendable (Double) -> Void) async throws -> URL {
        guard let asset = Self.asset(item), let name = await name(of: item) else { throw SendFailure.unreadable }
        switch asset.mediaType {
        case .image: return try await takePhoto(asset, named: name, downloading)
        case .video: return try await takeVideo(asset, named: name, downloading)
        default: throw SendFailure.unreadable
        }
    }

    private static func asset(_ item: String) -> PHAsset? {
        PHAsset.fetchAssets(withLocalIdentifiers: [item], options: nil).firstObject
    }

    private static func isInCloud(_ info: [AnyHashable: Any]?) -> Bool {
        (info?[PHImageResultIsInCloudKey] as? NSNumber)?.boolValue == true
    }

    // MARK: Photos

    private func takePhoto(_ asset: PHAsset, named name: String, _ downloading: @escaping @Sendable (Double) -> Void) async throws -> URL {
        // First without the network, so that the library says whether the item is on the phone
        var result = try await photoData(asset, network: nil)
        if result.data == nil, Self.isInCloud(result.info) {
            downloading(0)
            result = try await photoData(asset, network: downloading)
            guard result.data != nil else { throw SendFailure.iCloudDownload }
        }
        guard let data = result.data else { throw SendFailure.unreadable }
        // Written under the library's name with the extension of what PhotoKit gave, so that copyPhoto names the copy
        let type = result.type.flatMap { UTType($0) }
        let stem = (name as NSString).deletingPathExtension
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let source = folder.appendingPathComponent(stem).appendingPathExtension(type?.preferredFilenameExtension ?? (name as NSString).pathExtension)
        do {
            try data.write(to: source)
            return try LibraryMedia.copyPhoto(source)
        } catch { throw SendFailure.unreadable }
    }

    private struct PhotoResult: @unchecked Sendable {
        let data: Data?
        let type: String?
        let info: [AnyHashable: Any]?
    }

    private func photoData(_ asset: PHAsset, network progress: (@Sendable (Double) -> Void)?) async throws -> PhotoResult {
        let options = PHImageRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = progress != nil
        if let progress { options.progressHandler = { fraction, _, _, _ in progress(fraction) } }
        let request = RequestBox()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<PhotoResult, Error>) in
                request.id = PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, type, _, info in
                    if (info?[PHImageCancelledKey] as? NSNumber)?.boolValue == true {
                        return continuation.resume(throwing: CancellationError())
                    }
                    continuation.resume(returning: PhotoResult(data: data, type: type, info: info))
                }
            }
        } onCancel: {
            request.cancel()
        }
    }

    // MARK: Videos

    private func takeVideo(_ asset: PHAsset, named name: String, _ downloading: @escaping @Sendable (Double) -> Void) async throws -> URL {
        var result = try await video(asset, network: nil)
        if result.asset == nil, Self.isInCloud(result.info) {
            downloading(0)
            result = try await video(asset, network: downloading)
            guard result.asset != nil else { throw SendFailure.iCloudDownload }
        }
        guard let video = result.asset else { throw SendFailure.unreadable }
        let stem = (name as NSString).deletingPathExtension
        if let file = video as? AVURLAsset {
            // The file as the library stores it, or its rendered edit
            do {
                return try OutgoingFiles.copy(of: file.url, named: "\(stem).\(file.url.pathExtension)")
            } catch { throw SendFailure.unreadable }
        }
        // A composition, such as a slow-motion video, has no file of its own and is rendered into one
        return try await export(video, named: "\(stem).mov")
    }

    private struct VideoResult: @unchecked Sendable {
        let asset: AVAsset?
        let info: [AnyHashable: Any]?
    }

    private func video(_ asset: PHAsset, network progress: (@Sendable (Double) -> Void)?) async throws -> VideoResult {
        let options = PHVideoRequestOptions()
        options.version = .current
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = progress != nil
        if let progress { options.progressHandler = { fraction, _, _, _ in progress(fraction) } }
        let request = RequestBox()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<VideoResult, Error>) in
                request.id = PHImageManager.default().requestAVAsset(forVideo: asset, options: options) { video, _, info in
                    if (info?[PHImageCancelledKey] as? NSNumber)?.boolValue == true {
                        return continuation.resume(throwing: CancellationError())
                    }
                    continuation.resume(returning: VideoResult(asset: video, info: info))
                }
            }
        } onCancel: {
            request.cancel()
        }
    }

    private func export(_ video: AVAsset, named name: String) async throws -> URL {
        guard let session = AVAssetExportSession(asset: video, presetName: AVAssetExportPresetHighestQuality) else {
            throw SendFailure.unreadable
        }
        let target = try OutgoingFiles.create(named: name) { _ in }
        do {
            try await session.export(to: target, as: .mov)
            return target
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw SendFailure.unreadable
        }
    }
}

/// The id of a PhotoKit request, for cancelling it from another thread
private final class RequestBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _id: PHImageRequestID?
    private var cancelled = false

    var id: PHImageRequestID? {
        get { lock.withLock { _id } }
        set {
            let cancelNow = lock.withLock {
                _id = newValue
                return cancelled
            }
            if cancelNow, let newValue { PHImageManager.default().cancelImageRequest(newValue) }
        }
    }

    func cancel() {
        let id = lock.withLock {
            cancelled = true
            return _id
        }
        if let id { PHImageManager.default().cancelImageRequest(id) }
    }
}

extension SendFailure {
    /// Why an item could not be taken from the library: the download from iCloud only when the library stated the item
    /// is not on the phone, anything else unreadable (ios-client::REQ-002/AC-13)
    static func ofTaking(_ error: Error) -> SendFailure {
        error as? SendFailure == .iCloudDownload ? .iCloudDownload : .unreadable
    }
}
