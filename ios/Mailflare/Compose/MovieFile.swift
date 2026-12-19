import CoreTransferable
import Foundation
import UniformTypeIdentifiers

/// A video from Photos as a file. Loaded as `Data`, a long video would be held in memory whole;
/// this way the system hands over a file, which is copied by the file system before it goes away.
/// The composer then copies it into the message's folder and removes this copy.
nonisolated struct MovieFile: Transferable {
	let url: URL

	static var transferRepresentation: some TransferRepresentation {
		FileRepresentation(contentType: .movie) { movie in
			SentTransferredFile(movie.url)
		} importing: { received in
			// The received file is gone once this returns.
			let folder = URL.temporaryDirectory.appending(path: "movie-\(UUID().uuidString)", directoryHint: .isDirectory)
			try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
			let copy = folder.appending(path: received.file.lastPathComponent, directoryHint: .notDirectory)
			try FileManager.default.copyItem(at: received.file, to: copy)
			return MovieFile(url: copy)
		}
	}
}
