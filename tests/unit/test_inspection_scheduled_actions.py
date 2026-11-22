"""巡检调度动作参数模型的范围互斥校验。

底层 _resolve_bulk_devices 是并集语义，三种范围并存会被静默并集巡检、
三类全空会在每次执行时 400——都在参数模型上拒绝（P2 加固）。
"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from src.apps.device_management.backend.api import DeviceBulkFilters
from src.apps.inspection.backend.scheduled_actions import PatrolLaunchParams


def test_single_device_scope_passes():
    params = PatrolLaunchParams(device_ids=["dev-1", "dev-2"])
    assert params.device_ids == ["dev-1", "dev-2"]


def test_single_dynamic_group_scope_passes():
    params = PatrolLaunchParams(dynamic_group_id="dg-1")
    assert params.dynamic_group_id == "dg-1"


def test_single_filter_group_scope_passes():
    params = PatrolLaunchParams(filters=DeviceBulkFilters(group="核心交换机组"))
    assert params.filters.group == "核心交换机组"


def test_empty_scope_rejected():
    """三类范围全空：保存能过、执行必 400——必须在参数模型上拒绝。"""
    with pytest.raises(ValidationError, match="巡检范围不能为空"):
        PatrolLaunchParams()


def test_device_and_dynamic_group_rejected():
    with pytest.raises(ValidationError, match="互斥"):
        PatrolLaunchParams(device_ids=["dev-1"], dynamic_group_id="dg-1")


def test_device_and_filters_rejected():
    with pytest.raises(ValidationError, match="互斥"):
        PatrolLaunchParams(
            device_ids=["dev-1"],
            filters=DeviceBulkFilters(group="核心交换机组"),
        )


def test_blank_values_do_not_count_as_scope():
    """空列表 / 空白字符串不算已指定范围（与前端 allowClear 空值一致）。"""
    with pytest.raises(ValidationError, match="巡检范围不能为空"):
        PatrolLaunchParams(device_ids=[], dynamic_group_id="  ", filters=DeviceBulkFilters())
