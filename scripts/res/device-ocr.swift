// Internal helper: local screenshot OCR. Permission lines go to the private controller pipe only.
import Foundation
import Vision
import ImageIO

do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = try JSONSerialization.jsonObject(with: input) as? [String: String],
          let encoded = request["image"], request["text"] != nil || ["permission-lines", "alert-clearance-lines", "profile-clearance", "classic-lock", "dora-alert-lines"].contains(request["mode"] ?? ""),
          let bytes = Data(base64Encoded: encoded), bytes.count <= 4 * 1024 * 1024,
          let source = CGImageSourceCreateWithData(bytes as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { exit(1) }
    let recognition = VNRecognizeTextRequest()
    recognition.recognitionLevel = .accurate
    recognition.usesLanguageCorrection = false
    if request["mode"] == "dora-alert-lines" {
        recognition.recognitionLanguages = ["en-US", "zh-Hans"]
        let labels = (request["labels"].flatMap { $0.data(using: .utf8) }).flatMap {
            try? JSONSerialization.jsonObject(with: $0) as? [String]
        } ?? []
        try VNImageRequestHandler(cgImage: image).perform([recognition])
        var rows: [[String: Any]] = [], controls: [[String: Any]] = []
        func record(_ text: String, _ box: CGRect) -> [String: Any] {
            return ["text": text, "x": box.midX, "y": 1 - box.midY, "width": box.width, "height": box.height]
        }
        for row in recognition.results ?? [] {
            guard let candidate = row.topCandidates(1).first, candidate.confidence >= 0.4,
                  candidate.string.count <= 256 else { continue }
            rows.append(record(candidate.string, row.boundingBox))
            var matches: [(Range<String.Index>, String, CGRect)] = []
            for label in labels {
                var search = candidate.string.startIndex..<candidate.string.endIndex
                while let span = candidate.string.range(of: label, options: [.caseInsensitive], range: search) {
                    let left = span.lowerBound == candidate.string.startIndex
                        || !candidate.string[candidate.string.index(before: span.lowerBound)].isLetter
                    let right = span.upperBound == candidate.string.endIndex
                        || !candidate.string[span.upperBound].isLetter
                    if left && right, let rectangle = try candidate.boundingBox(for: span) {
                        matches.append((span, String(candidate.string[span]), rectangle.boundingBox))
                    }
                    search = span.upperBound..<candidate.string.endIndex
                }
            }
            // A shorter grant word inside "Don't Allow" or "Always Allow"
            // is not a second control. Keep only maximal complete label spans.
            for match in matches {
                let contained = matches.contains { other in
                    other.0 != match.0 && other.0.lowerBound <= match.0.lowerBound && other.0.upperBound >= match.0.upperBound
                }
                if !contained { controls.append(record(match.1, match.2)) }
            }
        }
        guard rows.count <= 160, controls.count <= 160 else { exit(1) }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: ["rows": rows, "controls": controls]))
        exit(0)
    }
    if request["mode"] == "permission-lines" || request["mode"] == "alert-clearance-lines" || request["mode"] == "profile-clearance" {
        let profile = request["mode"] == "profile-clearance"
        let clearance = profile || request["mode"] == "alert-clearance-lines"
        if !clearance {
            // The iPhone 8 portrait permission panel is centred. Ignore the status bar and other edge content.
            recognition.regionOfInterest = CGRect(x: 0.13, y: 0.23, width: 0.74, height: 0.54)
        }
        try VNImageRequestHandler(cgImage: image).perform([recognition])
        let rows: [[String: Any]] = (recognition.results ?? []).compactMap { row in
            guard let candidate = row.topCandidates(1).first, candidate.string.count <= 256 else { return nil }
            let box = row.boundingBox
            return ["text": candidate.string, "x": box.midX, "y": 1 - box.midY, "height": box.height]
        }
        guard rows.count <= (clearance ? 96 : 32) else { exit(1) }
        if profile {
            // Compare the bright strokes to the rail immediately beside each
            // label, within the same vertical band. No video-area pixels enter
            // either sample, and OCR-box padding does not define the background.
            func luminance(_ box: CGRect) -> [String: Int]? {
                let width = CGFloat(image.width), height = CGFloat(image.height)
                let glyph = CGRect(x: box.minX * width, y: (1 - box.maxY) * height,
                                   width: box.width * width, height: box.height * height).integral
                guard glyph.width >= 8, glyph.height >= 5,
                      glyph.minY >= height * 0.91, glyph.maxY <= height * 0.98 else { return nil }
                let flank = max(4, Int(glyph.width) / 6), gutter = 2
                let inset = flank + gutter
                let rect = glyph.insetBy(dx: -CGFloat(inset), dy: 0)
                guard CGRect(x: 0, y: 0, width: width, height: height).contains(rect),
                      let crop = image.cropping(to: rect), crop.width == Int(rect.width), crop.height == Int(rect.height),
                      let ctx = CGContext(data: nil, width: crop.width, height: crop.height, bitsPerComponent: 8,
                                          bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0),
                      let data = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return nil }
                ctx.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
                func sample(_ columns: Range<Int>, _ percent: Int) -> Int {
                    var histogram = [Int](repeating: 0, count: 256)
                    for y in 0..<crop.height {
                        for x in columns { histogram[Int(data[y * ctx.bytesPerRow + x])] += 1 }
                    }
                    var remaining = columns.count * crop.height * percent / 100
                    for (luma, count) in histogram.enumerated() {
                        remaining -= count
                        if remaining < 0 { return luma }
                    }
                    return 255
                }
                let glyphColumns = inset..<(crop.width - inset)
                return ["ink": sample(glyphColumns, 95),
                        "background": max(sample(0..<flank, 75), sample((crop.width - flank)..<crop.width, 75))]
            }
            var anchors: [[String: Any]] = []
            for row in recognition.results ?? [] where (0.91...0.98).contains(1 - row.boundingBox.midY) {
                guard let candidate = row.topCandidates(1).first, candidate.confidence >= 0.8 else { continue }
                for label in ["home", "profile"] {
                    var search = candidate.string.startIndex..<candidate.string.endIndex
                    while let span = candidate.string.range(of: label, options: [.caseInsensitive], range: search) {
                        let left = span.lowerBound == candidate.string.startIndex
                            || !candidate.string[candidate.string.index(before: span.lowerBound)].isLetter
                        let right = span.upperBound == candidate.string.endIndex || !candidate.string[span.upperBound].isLetter
                        if left && right, let box = try candidate.boundingBox(for: span)?.boundingBox,
                           let luma = luminance(box) {
                            anchors.append(["label": label, "x": box.midX, "y": 1 - box.midY,
                                            "width": box.width, "height": box.height, "luma": luma])
                        }
                        search = span.upperBound..<candidate.string.endIndex
                    }
                }
            }
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: ["rows": rows, "anchors": anchors]))
            exit(0)
        }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: rows))
        exit(0)
    }
    if request["mode"] == "classic-lock" {
        // On this classic layout an app/Home has a small centred status-bar clock;
        // the lock screen instead has a large clock below it. Emit only the class.
        try VNImageRequestHandler(cgImage: image).perform([recognition])
        var lockUI = false
        var statusClock = false
        for row in recognition.results ?? [] {
            guard let candidate = row.topCandidates(1).first, candidate.confidence >= 0.5 else { continue }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let box = row.boundingBox
            let y = 1 - box.midY
            let centred = abs(box.midX - 0.5) <= 0.18
            let clock = text.range(of: #"^[0-9]{1,2}\s*[:：]\s*[0-9]{2}(\s*(am|pm))?$"#, options: .regularExpression) != nil
            lockUI = lockUI || (centred && clock && (0.08...0.46).contains(y) && box.height >= 0.04)
                || (centred && ["enter passcode", "press home to unlock", "iphone unavailable", "security lockout",
                    "输入密码", "按下主屏幕按钮以解锁", "iphone 不可用", "安全锁定"].contains(text))
            statusClock = statusClock || (centred && clock && y <= 0.045 && box.height < 0.033)
        }
        print(lockUI ? "LOCK_UI" : statusClock ? "STATUS_BAR_CLOCK" : "INCONCLUSIVE")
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
