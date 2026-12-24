package ai.omvrti.signals;

import android.Manifest;
import android.database.Cursor;
import android.provider.CallLog;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** Reads recent entries from the phone's call log, after the person allows it. */
@CapacitorPlugin(
    name = "PhoneCalls",
    permissions = { @Permission(strings = { Manifest.permission.READ_CALL_LOG }, alias = "callLog") }
)
public class CallLogPlugin extends Plugin {

    private static final int MOST = 200;

    @PluginMethod
    public void recent(PluginCall call) {
        if (getPermissionState("callLog") != PermissionState.GRANTED) {
            requestPermissionForAlias("callLog", call, "answered");
            return;
        }
        read(call);
    }

    @PermissionCallback
    private void answered(PluginCall call) {
        if (getPermissionState("callLog") == PermissionState.GRANTED) {
            read(call);
        } else {
            call.reject("Access to the call log was not allowed.");
        }
    }

    private void read(PluginCall call) {
        long since = call.getData().optLong("since");
        String[] columns = {
            CallLog.Calls.NUMBER, CallLog.Calls.CACHED_NAME, CallLog.Calls.TYPE,
            CallLog.Calls.DATE, CallLog.Calls.DURATION
        };
        JSArray calls = new JSArray();
        try (Cursor cursor = getContext().getContentResolver().query(
                CallLog.Calls.CONTENT_URI, columns, CallLog.Calls.DATE + " >= ?",
                new String[] { String.valueOf(since) }, CallLog.Calls.DATE + " DESC")) {
            while (cursor != null && cursor.moveToNext() && calls.length() < MOST) {
                JSObject entry = new JSObject();
                entry.put("number", cursor.isNull(0) ? "" : cursor.getString(0));
                entry.put("name", cursor.isNull(1) ? "" : cursor.getString(1));
                entry.put("type", cursor.getInt(2));
                entry.put("startedAt", cursor.getLong(3));
                entry.put("seconds", cursor.getLong(4));
                calls.put(entry);
            }
        } catch (SecurityException error) {
            call.reject("Android did not allow reading the call log.");
            return;
        }
        JSObject result = new JSObject();
        result.put("calls", calls);
        call.resolve(result);
    }
}
