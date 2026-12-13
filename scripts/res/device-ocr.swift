// Internal helper: local screenshot OCR. Permission lines go to the private controller pipe only.
import Foundation
import Vision
import ImageIO

do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = try JSONSerialization.jsonObject(with: input) as? [String: String],
          let encoded = request["image"], request["text"] != nil || request["mode"] == "permission-lines",
          let bytes = Data(base64Encoded: encoded), bytes.count <= 4 * 1024 * 1024,
          let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { exit(1) }
    let recognition = VNRecognizeTextRequest()
    recognition.recognitionLevel = .accurate
    recognition.usesLanguageCorrection = false
    if request["mode"] == "permission-lines" {
        // The iPhone 8 portrait permission panel is centred. Ignore the status bar and other edge content.
        recognition.regionOfInterest = CGRect(x: 0.13, y: 0.23, width: 0.74, height: 0.54)
        try VNImageRequestHandler(cgImage: image).perform([recognition])
        let rows: [[String: Any]] = (recognition.results ?? []).compactMap { row in
            guard let candidate = row.topCandidates(1).first, candidate.string.count <= 256 else { return nil }
            let box = row.boundingBox
            return ["text": candidate.string, "x": box.midX, "y": 1 - box.midY, "height": box.height]
        }
        guard rows.count <= 32 else { exit(1) }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: rows))
        exit(0)
    }
    guard let text = request["text"] else { exit(1) }
    try VNImageRequestHandler(cgImage: image).perform([recognition])
    let matches = try (recognition.results ?? []).flatMap { row -> [[String: Double]] in
        guard let candidate = row.topCandidates(1).first,
              candidate.confidence >= 0.5, !text.isEmpty else { return [] }
        // Vision can group adjacent controls into one line. Match a complete
        // text span and use its own box, rather than tapping the line centre.
        var boxes: [[String: Double]] = []
        var search = candidate.string.startIndex..<candidate.string.endIndex
        while let span = candidate.string.range(of: text, options: .literal, range: search) {
            let left = span.lowerBound == candidate.string.startIndex
                || !candidate.string[candidate.string.index(before: span.lowerBound)].isLetter
                && !candidate.string[candidate.string.index(before: span.lowerBound)].isNumber
            let right = span.upperBound == candidate.string.endIndex
                || !candidate.string[span.upperBound].isLetter && !candidate.string[span.upperBound].isNumber
            if left && right, let rectangle = try candidate.boundingBox(for: span) {
                let box = rectangle.boundingBox
                boxes.append(["x": box.minX, "y": 1 - box.maxY, "width": box.width, "height": box.height])
            }
            search = span.upperBound..<candidate.string.endIndex
        }
        return boxes
    }
    let output = try JSONSerialization.data(withJSONObject: ["matches": matches])
    FileHandle.standardOutput.write(output)
} catch {
    // Do not emit screenshot text or raw diagnostics.
    exit(1)
}
