package com.example.dto;

import com.example.dto.audit.AuditTrail;
import com.fasterxml.jackson.annotation.JsonUnwrapped;

/**
 * 组合展平示例:展示 @JsonUnwrapped 把嵌套模型字段直接提升进父模型。
 */
public class UnwrappedUserVO extends BaseAuditVO {

    /** 用户名 */
    private String username;

    /** 邮箱 */
    private String email;

    /** 与展平字段撞名的宿主字段:先声明,应被保留 */
    private String operator;

    /**
     * 展示信息(prefix 展平):phone/email 渲染为 public_phone/public_email,
     * UserContactRecord 自身不产出独立模型
     */
    @JsonUnwrapped(prefix = "public_")
    private UserContactRecord profile;

    /**
     * 审计信息(展平):AuditTrail 的字段平铺在根上
     */
    @JsonUnwrapped
    private AuditTrail audit;

    /**
     * 冲突展平:AuditTrail 的 operator 与本类同名字段撞名,保留首个并告警
     */
    @JsonUnwrapped
    private AuditTrail otherAudit;
}
