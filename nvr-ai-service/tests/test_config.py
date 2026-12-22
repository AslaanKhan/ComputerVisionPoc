import pytest

from nvr_ai.config import DEFAULT_ORIGINS, HOST, from_env


def test_defaults_are_local_only():
    cfg = from_env({})
    assert cfg.host == HOST == '127.0.0.1'
    assert cfg.port == 8797
    assert cfg.origins == DEFAULT_ORIGINS
    assert cfg.provider == 'trt'


@pytest.mark.parametrize('env, message', [
    ({'NVR_AI_ORIGINS': 'https://example.com'}, "this PC's own pages"),
    ({'NVR_AI_ORIGINS': 'http://127.0.0.1.evil.com:80'}, "this PC's own pages"),
    ({'NVR_AI_PROVIDER': 'fp16'}, 'NVR_AI_PROVIDER'),
    ({'NVR_AI_PORT': '80'}, 'NVR_AI_PORT'),
    ({'NVR_AI_DFINE_SIZES': '480'}, 'NVR_AI_DFINE_SIZES'),
    ({'NVR_AI_DFINE_BATCHES': '2,4'}, 'NVR_AI_DFINE_BATCHES'),
    ({'NVR_AI_MAX_CONNECTIONS': '0'}, 'NVR_AI_MAX_CONNECTIONS'),
    ({'NVR_AI_MAX_CONNECTIONS': '65'}, 'NVR_AI_MAX_CONNECTIONS'),
    ({'NVR_AI_MAX_CONNECTIONS': 'many'}, 'NVR_AI_MAX_CONNECTIONS'),
])
def test_unsafe_or_unknown_settings_are_refused(env, message):
    with pytest.raises(ValueError, match=message):
        from_env(env)


def test_origins_and_shapes_can_be_narrowed():
    cfg = from_env({'NVR_AI_ORIGINS': 'http://127.0.0.1:9000', 'NVR_AI_DFINE_SIZES': '320', 'NVR_AI_DFINE_BATCHES': '1,4'})
    assert cfg.origins == ('http://127.0.0.1:9000',)
    assert cfg.dfine_sizes == (320,) and cfg.dfine_batches == (1, 4)


def test_rfdetr_is_the_default_detector_with_dfine_as_fallback():
    cfg = from_env({})
    assert cfg.detectors == ('rfdetr', 'dfine')
    assert cfg.rfdetr_precision == 'auto'
    assert cfg.shapes('rfdetr') == [(640, 1), (640, 2), (640, 4), (640, 8), (960, 1)]
    assert cfg.shapes('dfine') == [(320, 1), (640, 1)]


def test_detectors_can_be_chosen_and_dfine_left_out():
    cfg = from_env({'NVR_AI_DETECTORS': 'rfdetr', 'NVR_AI_RFDETR_SIZES': '640', 'NVR_AI_RFDETR_BATCHES': '1,8',
                    'NVR_AI_RFDETR_PRECISION': 'FP32'})
    assert cfg.shapes('dfine') == []
    assert cfg.shapes('rfdetr') == [(640, 1), (640, 8)]
    assert cfg.rfdetr_precision == 'fp32'


@pytest.mark.parametrize('env, message', [
    ({'NVR_AI_DETECTORS': 'yolo'}, 'NVR_AI_DETECTORS'),
    ({'NVR_AI_DETECTORS': ''}, 'NVR_AI_DETECTORS'),
    ({'NVR_AI_DETECTORS': 'rfdetr,rfdetr'}, 'NVR_AI_DETECTORS'),
    ({'NVR_AI_RFDETR_SIZES': '320'}, 'NVR_AI_RFDETR_SIZES'),
    ({'NVR_AI_RFDETR_BATCHES': '1,16'}, 'NVR_AI_RFDETR_BATCHES'),
    ({'NVR_AI_RFDETR_BATCHES': '4,8'}, 'NVR_AI_RFDETR_BATCHES'),
    ({'NVR_AI_RFDETR_PRECISION': 'int8'}, 'NVR_AI_RFDETR_PRECISION'),
])
def test_bad_detector_settings_are_refused(env, message):
    with pytest.raises(ValueError, match=message):
        from_env(env)


def test_enough_connections_for_one_lab_page_each():
    # Each lab page holds one connection; the GPU work is capped by the shared queue, not by connections.
    cfg = from_env({})
    assert cfg.max_connections == 16
    assert cfg.max_queue == 32
    assert from_env({'NVR_AI_MAX_CONNECTIONS': '4'}).max_connections == 4
