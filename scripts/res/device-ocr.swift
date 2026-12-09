// Internal helper: local screenshot OCR, returning exact match boxes only.
import Foundation
import Vision
import ImageIO

do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = try JSONSerialization.jsonObject(with: input) as? [String: String],
          let encoded = request["image"], let text = request["text"],
          let bytes = Data(base64Encoded: encoded), bytes.count <= 4 * 1024 * 1024,
          let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { exit(1) }
    let recognition = VNRecognizeTextRequest()
    recognition.recognitionLevel = .accurate
    recognition.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([recognition])
    let matches = (recognition.results ?? []).compactMap { row -> [String: Double]? in
        guard let candidate = row.topCandidates(1).first,
              candidate.confidence >= 0.5, candidate.string == text else { return nil }
        let box = row.boundingBox
        return ["x": box.minX, "y": 1 - box.maxY, "width": box.width, "height": box.height]
    }
    let output = try JSONSerialization.data(withJSONObject: ["matches": matches])
    FileHandle.standardOutput.write(output)
} catch {
    // Do not emit screenshot text or raw diagnostics.
    exit(1)
}
