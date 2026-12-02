import unittest
from unittest.mock import Mock, patch

import supervisor as service


class RecoveryTests(unittest.TestCase):
    def component(self):
        return service.Component("api", ["python.exe", "api_server.py"], "api_server.py", {"root": "C:/tts"})

    @patch.object(service, "find_process")
    @patch.object(service.subprocess, "Popen")
    def test_existing_server_is_adopted_without_duplicate(self, spawn, find):
        process = Mock(pid=42)
        find.return_value = process
        component = self.component()
        component.ensure_running()
        self.assertIs(component.process, process)
        self.assertFalse(component.owned)
        spawn.assert_not_called()

    @patch.object(service.time, "monotonic")
    @patch.object(service, "find_process")
    def test_exited_process_has_restart_backoff(self, find, clock):
        component = self.component()
        component.process = Mock()
        component.process.is_running.return_value = False
        clock.return_value = 100
        component.ensure_running()
        find.assert_not_called()
        clock.return_value = 131
        find.return_value = Mock(pid=43)
        component.ensure_running()
        find.assert_called_once()

    @patch.object(service.time, "monotonic", return_value=701)
    def test_health_timeout_only_terminates_owned_process(self, clock):
        component = self.component()
        component.process = Mock()
        component.failed_since = 100
        component.health(False)
        component.process.terminate.assert_not_called()
        component.owned = True
        component.health(False)
        component.process.terminate.assert_called_once()

    @patch.object(service.time, "monotonic", return_value=400)
    def test_slow_model_start_gets_grace_period(self, clock):
        component = self.component()
        component.process = Mock()
        component.owned = True
        component.failed_since = 100
        component.health(False)
        component.process.terminate.assert_not_called()
        component.health(True)
        self.assertIsNone(component.failed_since)

    @patch.object(service, "aws")
    def test_url_update_preserves_other_settings_and_uses_revision(self, aws):
        import json
        aws.return_value = {"RevisionId": "revision-1", "Environment": {"Variables": {"OTHER": "keep"}}}
        service.synchronize_urls({}, "https://example.test")
        updates = [call.args for call in aws.call_args_list if call.args[2] == "update-function-configuration"]
        self.assertEqual(len(updates), len(service.FUNCTIONS))
        for args in updates:
            self.assertEqual(args[args.index("--revision-id") + 1], "revision-1")
            values = json.loads(args[args.index("--environment") + 1])["Variables"]
            self.assertEqual(values, {"OTHER": "keep", "ZAKICORP_TTS_URL": "https://example.test"})

    @patch.object(service, "aws")
    def test_unchanged_url_never_updates_lambda(self, aws):
        aws.return_value = {"Environment": {"Variables": {"ZAKICORP_TTS_URL": "https://example.test"}}}
        service.synchronize_urls({}, "https://example.test")
        self.assertEqual(len(aws.call_args_list), len(service.FUNCTIONS))
        self.assertTrue(all(call.args[2] == "get-function-configuration" for call in aws.call_args_list))



class ExtraApiTests(unittest.TestCase):
    VOX = {"name": "vox", "python": "C:/vox/.venv/Scripts/python.exe", "root": "C:/vox",
           "script": "api_server.py", "health": "http://127.0.0.1:8001/vox/health"}

    def test_no_extra_apis_by_default(self):
        self.assertEqual(service.extra_apis({"root": "C:/tts"}), [])

    @patch.object(service, "find_process")
    def test_extra_api_runs_from_its_own_folder_and_python(self, find):
        (component, health_url), = service.extra_apis({"root": "C:/tts", "extra_apis": [self.VOX]})
        self.assertEqual(component.command, ["C:/vox/.venv/Scripts/python.exe", "-u", "api_server.py"])
        self.assertEqual(health_url, "http://127.0.0.1:8001/vox/health")
        find.return_value = Mock(pid=44)
        component.ensure_running()
        # Same script name as the main API: the folder is what keeps the two apart.
        find.assert_called_once_with("C:/vox/.venv/Scripts/python.exe", "api_server.py", "C:/vox")

    @patch.object(service, "find_process")
    def test_main_api_is_still_matched_by_its_root(self, find):
        find.return_value = Mock(pid=45)
        service.Component("api", ["python.exe", "api_server.py"], "api_server.py", {"root": "C:/tts"}).ensure_running()
        find.assert_called_once_with("python.exe", "api_server.py", "C:/tts")

    def test_reserved_names_are_refused(self):
        with self.assertRaises(RuntimeError):
            service.extra_apis({"root": "C:/tts", "extra_apis": [dict(self.VOX, name="api")]})

    @patch.object(service, "get_json")
    def test_watch_extra_reports_errors_instead_of_raising(self, get_json):
        component = Mock()
        component.ensure_running.side_effect = RuntimeError("Multiple matching processes")
        self.assertEqual(service.watch_extra(component, "http://x"), "RuntimeError: Multiple matching processes")
        component = Mock()
        get_json.side_effect = OSError("refused")
        self.assertIsNone(service.watch_extra(component, "http://x"))
        component.health.assert_called_once_with(False)
        get_json.side_effect = None
        get_json.return_value = {"status": "ok"}
        service.watch_extra(component, "http://x")
        component.health.assert_called_with(True)


class QueueWatchTests(unittest.TestCase):
    @patch.object(service.time, "monotonic")
    def test_warns_on_queue_or_wait_at_most_every_five_minutes(self, clock):
        watch = service.QueueWatch({})
        clock.return_value = 1000
        self.assertFalse(watch.observe(None))
        self.assertFalse(watch.observe({"pending": 3}))   # engine without the counters
        self.assertFalse(watch.observe({"queue_length": 0, "max_wait_ms": 200}))
        self.assertTrue(watch.observe({"queue_length": 2, "max_wait_ms": 0}))
        clock.return_value = 1100
        self.assertFalse(watch.observe({"queue_length": 2, "max_wait_ms": 0}))
        clock.return_value = 1301
        self.assertTrue(watch.observe({"queue_length": 0, "max_wait_ms": 1500}))


if __name__ == "__main__":
    unittest.main()
