package org.example.resdevice;

import android.os.Bundle;
import android.graphics.Rect;
import android.util.Base64;
import android.view.accessibility.AccessibilityNodeInfo;
import com.android.uiautomator.core.UiObject;
import com.android.uiautomator.core.UiSelector;
import com.android.uiautomator.testrunner.UiAutomatorTestCase;
import java.nio.charset.StandardCharsets;

// A stock uiautomator test, not an installed application or input method.
public class DeviceFieldText extends UiAutomatorTestCase {
    private static String decode(String s) {
        return new String(Base64.decode(s.substring(1), Base64.DEFAULT), StandardCharsets.UTF_8);
    }

    public void testInsert() {
        Bundle args = getParams();
        String pkg = args.getString("pkg"), id = decode(args.getString("rid"));
        UiSelector selector = new UiSelector().packageName(pkg).focused(true).className(decode(args.getString("kind")));
        if (!id.isEmpty()) selector = selector.resourceId(id);
        class Field extends UiObject {
            Field(UiSelector target) { super(target); }
            AccessibilityNodeInfo node() { return findAccessibilityNodeInfo(0); }
        }
        AccessibilityNodeInfo field = new Field(selector).node();
        assertTrue("field changed", field != null && field.isEditable() && !field.isPassword() && field.isFocused()
            && pkg.contentEquals(field.getPackageName()));
        Rect rect = new Rect();
        field.getBoundsInScreen(rect);
        assertEquals("field moved", args.getString("box"), rect.left + "," + rect.top + "," + rect.right + "," + rect.bottom);
        String text = field.getText() == null || field.isShowingHintText() ? "" : field.getText().toString();
        int start = field.getTextSelectionStart(), end = field.getTextSelectionEnd();
        if (start == -1 && end == -1) start = end = text.length();
        assertTrue("invalid selection", start >= 0 && end >= 0 && Math.max(start, end) <= text.length());
        String expected = text.substring(0, Math.min(start, end)) + decode(args.getString("value")) + text.substring(Math.max(start, end));
        Bundle change = new Bundle();
        change.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, expected);
        assertTrue("text action rejected", field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, change));
        assertTrue("text readback failed", field.refresh() && expected.contentEquals(field.getText()));
    }
}
